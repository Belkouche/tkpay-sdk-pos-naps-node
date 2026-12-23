import type { ReceiptLine } from "./protocol/receipt.js";
import type { ProtocolVersion } from "./protocol/tlv.js";

/** Terminal transport type. */
export type TransportType = "tcp" | "serial";

/**
 * Terminal on the USB serial transport. "auto" (default) identifies it from the USB ports when
 * the port opens.
 */
export type SerialDevice = "auto" | "ingenico" | "sunmi";

export interface NapsClientOptions {
  /** Transport: "tcp" (Sunmi P2/P3) or "serial" (Ingenico Lane). Default "tcp". */
  transport?: TransportType;

  // --- TCP (Sunmi P2/P3) ---
  tcpHost?: string;
  tcpPort?: number; // default 4444
  tcpConnectTimeoutMs?: number; // default 120_000

  // --- USB serial (Ingenico Lane) ---
  /** Serial port path (e.g. /dev/tty.usbmodem1201, COM3). */
  serialPath?: string;
  serialBaudRate?: number; // default 115200
  /**
   * Terminal behind the serial port. "ingenico": Lane3600, requests end with the protocol
   * terminator and lengths count UTF-8 bytes. "sunmi": a Sunmi P2 over USB, framed as over TCP:
   * no terminator on requests (a '!' may crash its payment app), text read as UTF-8, and no
   * network test (TM 009). "auto" (default): identified from the USB ports when the port opens
   * (vendor id 0b00 → ingenico; manufacturer "SUNMI" or vendor id 05c6 → sunmi; both present →
   * error). A `serialPath` not identified as a Sunmi is driven as an Ingenico.
   */
  serialDevice?: SerialDevice;
  /**
   * NAPS TLV protocol generation for the serial terminal. v1 terminals terminate
   * responses with '?' and ignore the §4.2 confirmation extras; v2 (NapsPay v5.4.4+)
   * uses '!' and reads MT/NCAR/DAEX on the confirmation. Default "v2".
   */
  protocolVersion?: ProtocolVersion;

  // --- Common ---
  /** Register ID (2 digits) for the NCAI field. Default "01". */
  registerId?: string;
  /** Cashier ID (5 digits) for the NCAI field. Default "00001". */
  cashierId?: string;

  paymentTimeoutMs?: number; // default 120_000
  confirmationTimeoutMs?: number; // default 40_000 (protocol deadline)
  testTimeoutMs?: number; // default 90_000 (Lane3600 answers TM 003/008/009 after ~30 s)
  referencingTimeoutMs?: number; // default 60_000
}

export interface ResolvedOptions extends Required<Omit<NapsClientOptions, "tcpHost" | "serialPath">> {
  tcpHost?: string;
  serialPath?: string;
}

export const DEFAULTS: ResolvedOptions = {
  transport: "tcp",
  tcpPort: 4444,
  tcpConnectTimeoutMs: 120_000,
  serialBaudRate: 115200,
  serialDevice: "auto",
  protocolVersion: "v2",
  registerId: "01",
  cashierId: "00001",
  paymentTimeoutMs: 120_000,
  confirmationTimeoutMs: 40_000,
  testTimeoutMs: 90_000,
  referencingTimeoutMs: 60_000,
};

/**
 * Merge user options over defaults. `protocolVersion` defaults to "v2" on both transports: the
 * Ingenico Lane3600 over USB ends every reply with '!' and was only verified with '!'-terminated
 * requests. An explicit `protocolVersion` ("v1" for legacy terminals) wins.
 */
export function resolveOptions(options: NapsClientOptions = {}): ResolvedOptions {
  return { ...DEFAULTS, ...options };
}

export interface PaymentResult {
  isSuccess: boolean;
  isCancelled: boolean;
  responseCode?: string;
  responseMessage?: string;
  authorizationNumber?: string;
  cardNumber?: string;
  cardScheme?: string;
  stan?: string;
  approvalCode?: string;
  transactionDate?: string;
  transactionTime?: string;
  /** DATR (018) — original transaction date, on cancellation responses. */
  originalTransactionDate?: string;
  /** HETR (019) — original transaction time, on cancellation responses. */
  originalTransactionTime?: string;
  /** DAEX (017) — card expiry (YYMM). */
  cardExpiry?: string;
  /** DP (010) of the first response, as sent: the merchant copy on payments/voids, the decline or duplicate receipt otherwise. */
  receiptText?: string;
  receiptLines?: ReceiptLine[];
  /** Merchant copy ("Copie Commerçant"): DP of TM 101 (payment), or of TM 104 on a void (TM 103 if the terminal sends one there). */
  merchantReceiptText?: string;
  merchantReceiptLines?: ReceiptLine[];
  /** Customer copy ("Copie Client"): DP of TM 102 (payment); on a void, only when the terminal also sent a TM 103 receipt. */
  customerReceiptText?: string;
  customerReceiptLines?: ReceiptLine[];
  cardholderName?: string;
  /** EM (040) — card entry mode (e.g. contactless, chip). */
  entryMode?: string;
  /** NCAI (003) echoed by the terminal (register + cashier). */
  ncai?: string;
  /** NS (004) — sequence number of the transaction. */
  sequence?: string;
  /**
   * Void outcome unknown (no TM 104 reply, or TM 104 CR=995): the reversal may or may not
   * have executed. Never a success — verify with `duplicateReceipt(stan)`.
   */
  isPending?: boolean;
}

export interface TestResult {
  isSuccess: boolean;
  responseCode?: string;
  message?: string;
}

export interface ReferencingResult {
  isSuccess: boolean;
  responseCode?: string;
  /** TIDE (020) echoed by the terminal: which parameter set was loaded. */
  parameterSet?: string;
  receiptText?: string;
  receiptLines?: ReceiptLine[];
}

/** @deprecated Result of the deprecated {@link NapsClient.settlement}: always `"UNSUPPORTED"`. */
export interface SettlementResult {
  isSuccess: boolean;
  responseCode?: string;
  message?: string;
  date?: string;
  time?: string;
}

export interface TotalsResult {
  isSuccess: boolean;
  responseCode?: string;
  receiptText?: string;
  receiptLines?: ReceiptLine[];
}
