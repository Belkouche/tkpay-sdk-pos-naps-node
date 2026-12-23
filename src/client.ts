import {
  resolveOptions,
  type NapsClientOptions,
  type PaymentResult,
  type ReferencingResult,
  type ResolvedOptions,
  type SerialDevice,
  type SettlementResult,
  type TestResult,
  type TotalsResult,
} from "./models.js";
import { parseReceipt, type ReceiptLine } from "./protocol/receipt.js";
import {
  TAG,
  TM,
  TIDE,
  buildCancellation,
  buildCancellationConfirmation,
  buildConfirmation,
  buildMessage,
  describeResponse,
  extractLastMessage,
  isApproved,
  maskPan,
  parseMessage,
} from "./protocol/tlv.js";
import { TerminalTimeoutError, type Transport } from "./transport/transport.js";
import { TcpTransport } from "./transport/tcp.js";
import { createSerialTransport } from "./transport/serial.js";
import { findIngenicoPort, findSunmiPort, listPorts, resolveSerialTarget, type IdentifiedDevice, type PortInfo } from "./discovery.js";

/**
 * Unified NAPS terminal client. Supports Sunmi P2/P3 (TCP) and Ingenico Lane
 * (USB serial) through one API. Two-phase payment: authorization (TM 001) then
 * confirmation (TM 002).
 */
export class NapsClient {
  private readonly opts: ResolvedOptions;
  private readonly transport: Transport;
  private sequence = 1;

  /** @param transport optional injected transport (used in tests). */
  constructor(options: NapsClientOptions = {}, transport?: Transport) {
    this.opts = resolveOptions(options);
    this.transport = transport ?? this.createTransport();
  }

  private createTransport(): Transport {
    if (this.opts.transport === "serial") return createSerialTransport(this.opts);
    return new TcpTransport(this.opts);
  }

  get isConnected(): boolean {
    return this.transport.isConnected;
  }
  connect(): Promise<void> {
    return this.transport.connect();
  }
  disconnect(): void {
    this.transport.disconnect();
  }

  private get ncai(): string {
    return this.opts.registerId + this.opts.cashierId;
  }

  private nextSequence(): string {
    const ns = String(this.sequence).padStart(6, "0");
    this.sequence = (this.sequence % 999999) + 1;
    return ns;
  }

  /** NCAI + a fresh sequence for single-frame management operations. */
  private managementFields(): { ncai: string; ns: string } {
    return { ncai: this.ncai, ns: this.nextSequence() };
  }

  /** Process a payment (MAD). Two-phase: TM 001 authorization then TM 002 confirmation. */
  async pay(amountMad: number, _orderId?: string): Promise<PaymentResult> {
    const amountCentimes = Math.round(amountMad * 100);
    const ncai = this.ncai;
    const ns = this.nextSequence();

    const payMsg = buildMessage(TM.PAYMENT, { ncai, ns, amountCentimes });
    let payResp: string;
    try {
      payResp = await this.transport.sendReceive(payMsg, this.opts.paymentTimeoutMs);
    } catch (e) {
      if (e instanceof TerminalTimeoutError) {
        return { isSuccess: false, isCancelled: false, responseCode: "TIMEOUT", responseMessage: "Payment request timed out" };
      }
      throw e;
    }

    const payFields = parseMessage(payResp);
    const cr = payFields[TAG.CR];
    if (!isApproved(cr)) return mapResult(payFields, false);

    // The TM 101 DP of an approved payment is the merchant copy.
    const approved = merchantCopy(mapResult(payFields, true));
    const stan = payFields[TAG.STAN];
    // Approved but no STAN: no confirmation can be sent, so the terminal reverses the sale.
    if (!stan) {
      return { ...approved, isSuccess: false, responseCode: "INVALID_RESPONSE", responseMessage: "Approved without a STAN: not confirmed" };
    }

    // Spec §4.2: echo MT/NCAR/DAEX from the approved payment.
    const confMsg = buildConfirmation(stan, {
      ncai,
      ns,
      amountCentimes,
      ncar: payFields[TAG.NCAR],
      daex: payFields[TAG.DAEX],
    });
    try {
      const confResp = await this.transport.sendReceive(confMsg, this.opts.confirmationTimeoutMs);
      const confFields = parseMessage(confResp);
      const confCr = confFields[TAG.CR];
      // The Phase-2 (TM 102) DP is the customer copy of the receipt.
      const confDp = confFields[TAG.DP];
      const result: PaymentResult = {
        ...approved,
        customerReceiptText: confDp,
        customerReceiptLines: confDp ? parseReceipt(confDp) : undefined,
      };
      // The terminal can refuse the confirmation (302 = sale not found, 482 = already
      // cancelled — it auto-reverses). That is not an approval.
      if (confCr !== undefined && confCr !== "000") {
        return {
          ...result,
          isSuccess: false,
          responseCode: confCr,
          responseMessage: `Confirmation refused: ${describeResponse(confCr)}`,
        };
      }
      return result;
    } catch (e) {
      // No TM 102 (timeout, connection lost or reset, unreadable reply): the outcome is unknown.
      // Reported as declined, never as an approval; the STAN, masked card and merchant copy are
      // kept so the terminal's last ticket can be checked.
      const cause =
        e instanceof TerminalTimeoutError ? "timed out" : `not received (${e instanceof Error ? e.message : String(e)})`;
      return {
        ...approved,
        isSuccess: false,
        responseCode: "TIMEOUT",
        responseMessage: `Confirmation ${cause}: result unknown, check the terminal's last ticket`,
      };
    }
  }

  /**
   * Cancel/void a payment by STAN. NapsPay v5.4.4 requires the original amount (MAD).
   * Two-phase on the same connection (v2 §4.3–4.4): TM 003 → 103 CR=000 only means the
   * transaction was found; TM 004 → 104 executes the reversal (CR 000/480 = completed).
   * No TM 104 reply, or CR=995, yields `isPending: true` (not a success) with the STAN
   * — verify with `duplicateReceipt(stan)`. Live terminals send no receipt with TM 103;
   * the TM 104 receipt is returned as the merchant copy.
   * @param originalSequence NS of the payment to void, sent as NSA (005) on TM 003.
   */
  async cancel(stan: string, amountMad?: number, originalSequence?: string): Promise<PaymentResult> {
    const ns = this.nextSequence();
    const amountCentimes = amountMad !== undefined ? Math.round(amountMad * 100) : undefined;
    const msg = buildCancellation(stan, { ncai: this.ncai, ns, amountCentimes, originalSequence });
    try {
      const resp = await this.transport.sendReceive(msg, this.opts.testTimeoutMs);
      const fields = parseMessage(extractLastMessage(resp));
      const tm = fields[TAG.TM];
      const cr = fields[TAG.CR];
      const result = mapResult(fields, false);
      if (tm !== "103" || cr !== "000") {
        // A terminal answering TM 003 directly with a completed TM 104 is still a void.
        // Success is decided by TM+CR, not the payment-approval set (480 is a valid void).
        const done = tm === "104" && (cr === "000" || cr === "480");
        return { ...result, isSuccess: done, isCancelled: done || result.isCancelled };
      }

      // The TM 103 DP is the merchant copy of the void; kept on every outcome below.
      const found = merchantCopy(result);

      // Phase 2: Cancellation Confirmation (TM 004 → 104) executes the reversal.
      const confMsg = buildCancellationConfirmation(fields[TAG.STAN] ?? stan, {
        ncai: this.ncai,
        ns, // same NS as the TM 003 it confirms
        amount: fields[TAG.MT] ?? (amountCentimes ? String(amountCentimes) : undefined),
        currency: fields[TAG.DE],
        datr: fields[TAG.DATR],
        hetr: fields[TAG.HETR],
      });
      let confFields: Record<string, string> | undefined;
      try {
        confFields = parseMessage(await this.transport.sendReceive(confMsg, this.opts.confirmationTimeoutMs));
      } catch (e) {
        if (!(e instanceof TerminalTimeoutError)) throw e;
      }
      const confCr = confFields?.[TAG.CR];
      // Fail closed: no reply, no CR, or 995 (seen alongside completed voids on live
      // terminals) means the outcome is unknown — pending, never success.
      if (confCr === undefined || confCr === "995") {
        return {
          ...found,
          isSuccess: false,
          isCancelled: false,
          isPending: true,
          responseCode: confCr ?? "TIMEOUT",
          responseMessage: `Cancellation unconfirmed (${confCr ?? "no TM 104 reply"}): verify with duplicateReceipt(stan)`,
        };
      }
      if (confCr !== "000" && confCr !== "480") {
        return {
          ...found,
          isSuccess: false,
          isCancelled: false,
          responseCode: confCr,
          responseMessage: `Cancellation confirmation refused: ${describeResponse(confCr)}`,
        };
      }
      const confDp = confFields?.[TAG.DP];
      const confLines = confDp ? parseReceipt(confDp) : undefined;
      const done = {
        ...found,
        isSuccess: true,
        isCancelled: true,
        responseCode: confCr,
        stan: confFields?.[TAG.STAN] ?? found.stan,
      };
      // Live terminals (Sunmi P2, Lane3600): TM 103 has no DP and TM 104 carries the only void
      // receipt, the merchant copy. Otherwise TM 103 is the merchant copy, TM 104 the customer's.
      if (!found.merchantReceiptText && confDp) {
        return {
          ...done,
          receiptText: confDp,
          receiptLines: confLines,
          merchantReceiptText: confDp,
          merchantReceiptLines: confLines,
        };
      }
      return { ...done, customerReceiptText: confDp, customerReceiptLines: confLines };
    } catch (e) {
      if (e instanceof TerminalTimeoutError) {
        return { isSuccess: false, isCancelled: false, responseCode: "TIMEOUT", responseMessage: "Cancel request timed out" };
      }
      throw e;
    }
  }

  /**
   * Network test (TM 009). Ingenico over USB only: over TCP or to a Sunmi over USB nothing is
   * sent and the result has `responseCode: "UNSUPPORTED"`. The NapsPay app on Sunmi terminals does not implement TM 009
   * (it answers TM 101 with CR 902), and a test frame crashed the app on a Sunmi P2.
   */
  async networkTest(): Promise<TestResult> {
    if (this.opts.transport !== "serial" || (await this.serialDevice()) === "sunmi") {
      return {
        isSuccess: false,
        responseCode: "UNSUPPORTED",
        message: "Network test not supported on a Sunmi (the terminal's payment app does not implement TM 009)",
      };
    }
    const resp = await this.transport.sendReceive(buildMessage(TM.NETWORK_TEST, this.managementFields()), this.opts.testTimeoutMs);
    const cr = parseMessage(resp)[TAG.CR];
    return { isSuccess: cr === "000", responseCode: cr, message: cr === "000" ? "Network OK" : `Network test failed: CR=${cr}` };
  }

  /** @param tide "01" merchant (default) or "02" recharge parameter set. */
  async referencing(tide: string = TIDE.MERCHANT): Promise<ReferencingResult> {
    const msg = buildMessage(TM.REFERENCING, { ...this.managementFields(), extraFields: [[TAG.TIDE, tide]] });
    const resp = await this.transport.sendReceive(msg, this.opts.referencingTimeoutMs);
    const fields = parseMessage(resp);
    const cr = fields[TAG.CR];
    return { isSuccess: cr === "000", responseCode: cr, parameterSet: fields[TAG.TIDE] ?? tide, ...receipt(fields) };
  }

  async totals(): Promise<TotalsResult> {
    const resp = await this.transport.sendReceive(buildMessage(TM.TOTALS, this.managementFields()), this.opts.testTimeoutMs);
    const fields = parseMessage(resp);
    const cr = fields[TAG.CR];
    return { isSuccess: cr === "000", responseCode: cr, ...receipt(fields) };
  }

  /** @param stan STAN of a payment from the current business day; omit for the last one (v2 §4.6). */
  async duplicateReceipt(stan?: string): Promise<PaymentResult> {
    const extraFields: Array<[string, string]> = stan ? [[TAG.STAN, stan]] : [];
    const msg = buildMessage(TM.DUPLICATE, { ...this.managementFields(), extraFields });
    const resp = await this.transport.sendReceive(msg, this.opts.testTimeoutMs);
    return mapResult(parseMessage(resp), true);
  }

  async resetPinPad(): Promise<void> {
    await this.transport.sendReceive(buildMessage(TM.RESET_PINPAD, this.managementFields()), this.opts.testTimeoutMs);
  }

  /**
   * Sends nothing and returns `responseCode: "UNSUPPORTED"`. The ECR protocol has no
   * telecollecte message: TM 010 is the totals ticket (spec v2.0 §4.7), and a live Sunmi P2
   * answered it with the same totals before and after, so nothing was settled.
   * @deprecated Run the telecollecte from the terminal menu; use {@link totals} for the ticket.
   */
  async settlement(): Promise<SettlementResult> {
    return { isSuccess: false, responseCode: "UNSUPPORTED", message: "Telecollecte is not part of the NapsPay ECR protocol: run it from the terminal menu. Use totals() for the daily totals ticket." };
  }

  /**
   * Auto-discover the serial port of an Ingenico Lane (default) or a Sunmi over USB. "auto":
   * the port a client would open, or null when none is found or both terminals are present.
   */
  static async findPort(device: SerialDevice = "ingenico"): Promise<string | null> {
    if (device === "sunmi") return findSunmiPort();
    if (device === "ingenico") return findIngenicoPort();
    try {
      return resolveSerialTarget(await listPorts(), undefined, "auto").path;
    } catch {
      return null;
    }
  }

  /**
   * The terminal on the serial port: the configured one, or for "auto" the one identified from
   * the USB ports (sends nothing). An injected transport that cannot tell counts as an Ingenico.
   */
  private async serialDevice(): Promise<IdentifiedDevice> {
    if (this.opts.serialDevice !== "auto") return this.opts.serialDevice;
    const t = this.transport as Transport & { resolveDevice?: () => Promise<IdentifiedDevice> };
    return t.resolveDevice ? t.resolveDevice() : "ingenico";
  }

  /** List all available serial ports. */
  static listPorts(): Promise<PortInfo[]> {
    return listPorts();
  }
}

function merchantCopy(r: PaymentResult): PaymentResult {
  return { ...r, merchantReceiptText: r.receiptText, merchantReceiptLines: r.receiptLines };
}

/** The DP block of a response (card numbers already masked by parseMessage) and its parsed lines. */
function receipt(fields: Record<string, string>): { receiptText?: string; receiptLines?: ReceiptLine[] } {
  const dp = fields[TAG.DP];
  return { receiptText: dp, receiptLines: dp ? parseReceipt(dp) : undefined };
}

function mapResult(fields: Record<string, string>, isApprovedFlag: boolean): PaymentResult {
  const cr = fields[TAG.CR];
  const card = fields[TAG.NCAR];
  const dp = fields[TAG.DP]; // card numbers already masked by parseMessage
  return {
    isSuccess: isApprovedFlag && isApproved(cr),
    isCancelled: cr === "280" || cr === "480",
    responseCode: cr,
    responseMessage: describeResponse(cr),
    authorizationNumber: fields[TAG.NA],
    cardNumber: card ? maskPan(card) : undefined,
    // CardScheme has no dedicated v2 tag — leave undefined rather than mislabel DATR.
    cardScheme: undefined,
    stan: fields[TAG.STAN],
    approvalCode: fields[TAG.NA],
    transactionDate: fields[TAG.DA],
    transactionTime: fields[TAG.HE],
    originalTransactionDate: fields[TAG.DATR],
    originalTransactionTime: fields[TAG.HETR],
    cardExpiry: fields[TAG.DAEX],
    receiptText: dp,
    receiptLines: dp ? parseReceipt(dp) : undefined,
    cardholderName: fields[TAG.NPRT],
    entryMode: fields[TAG.EM],
    ncai: fields[TAG.NCAI],
    sequence: fields[TAG.NS],
  };
}
