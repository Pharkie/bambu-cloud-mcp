// Signing of print commands with the Bambu application certificate recovered from the user's own
// Bambu Studio (see signing/setup.py).
//
// In cloud mode a Bambu printer accepts pause, resume and stop only when the message carries a
// signature made with a Bambu application certificate that the printer trusts. The signed bytes
// are `{"print":<the print object exactly as it is sent>}`, so the message that goes to the
// printer is built from the very same text that was signed.
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface SigningMaterial {
  keyPem: string;     // the private key
  chainPem: string;   // leaf certificate, intermediate, application root
  crlPem: string;     // the revocation list that goes with the chain
  certId: string;     // tells the printer which certificate to check the signature against
}

const BEGIN_CERTIFICATE = "-----BEGIN CERTIFICATE-----";
const END_CERTIFICATE = "-----END CERTIFICATE-----";
const SELF_CHECK_TEXT = '{"print":{"sequence_id":"2000","command":"pause","param":""}}';

export const SETUP_HINT = "Run `npm run setup:signing` once on the computer that has Bambu Studio " +
  "installed to enable pause, resume and stop in cloud mode.";

export function signingDirectory(): string {
  return process.env.BAMBU_SIGNING_DIR || path.join(os.homedir(), ".bambu-mcp", "signing");
}

/** The first certificate of a PEM chain, which is the one commands are signed for. */
export function firstCertificate(chainPem: string): string {
  const end = chainPem.indexOf(END_CERTIFICATE);
  if (!chainPem.trimStart().startsWith(BEGIN_CERTIFICATE) || end < 0) {
    throw new Error("no certificate found in the chain");
  }
  return chainPem.slice(0, end + END_CERTIFICATE.length) + "\n";
}

/**
 * The certificate's serial number (lower-case hex) followed by its issuer, in the form Bambu's
 * printer expects. The printer takes the issuer's parts last to first, as RFC 4514 does, while
 * Node lists them in the order the certificate stores them.
 */
export function certificateId(leafPem: string): string {
  const cert = new crypto.X509Certificate(leafPem);
  let serial = cert.serialNumber.toLowerCase().replace(/:/g, "").replace(/^0+(?=.)/, "");
  if (serial.length % 2) serial = "0" + serial;
  const parts = cert.issuer.replace(/\r/g, "").split("\n").map((part) => part.trim()).filter(Boolean);
  return serial + parts.reverse().join(",");
}

/** The exact bytes the signature covers. */
export function signedText(family: string, body: Record<string, unknown>): string {
  return `{"${family}":${JSON.stringify(body)}}`;
}

export function signatureFor(material: SigningMaterial, text: string): string {
  const signature = crypto.sign("RSA-SHA256", Buffer.from(text, "utf8"),
    { key: material.keyPem, padding: crypto.constants.RSA_PKCS1_PADDING });
  return signature.toString("base64");
}

/** The message as it goes to the printer: the signature block, then the signed text unchanged. */
export function signedEnvelope(material: SigningMaterial, family: string, body: Record<string, unknown>): string {
  const text = signedText(family, body);
  const header = {
    sign_ver: "v1.0",
    sign_alg: "RSA_SHA256",
    sign_string: signatureFor(material, text),
    cert_id: material.certId,
    payload_len: Buffer.byteLength(text, "utf8"),
  };
  return `{"header":${JSON.stringify(header)},"${family}":${JSON.stringify(body)}}`;
}

/** True when a signature made with the key is confirmed by the certificate. */
export function keyMatchesCertificate(material: SigningMaterial): boolean {
  try {
    const certificate = new crypto.X509Certificate(firstCertificate(material.chainPem));
    return crypto.verify("RSA-SHA256", Buffer.from(SELF_CHECK_TEXT, "utf8"),
      { key: certificate.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(signatureFor(material, SELF_CHECK_TEXT), "base64"));
  } catch {
    return false;
  }
}

/** Read the recovered material. Returns null until `npm run setup:signing` has been run. */
export function loadSigningMaterial(directory: string = signingDirectory()): SigningMaterial | null {
  let material: SigningMaterial;
  try {
    const read = (name: string) => fs.readFileSync(path.join(directory, name), "utf8");
    material = { keyPem: read("key.pem"), chainPem: read("chain.pem"), crlPem: read("crl.pem"), certId: "" };
    // The setup wrote the id next to the key; prefer it, as it comes from the same tool that
    // recovered the certificate. The computed form is the fallback.
    const computed = certificateId(firstCertificate(material.chainPem));
    let stored = "";
    try {
      stored = read("cert_id.txt").trim();
    } catch {
      // older setups did not store the id: the certificate gives it
    }
    material.certId = stored || computed;
  } catch {
    return null;
  }
  if (!material.keyPem.includes("PRIVATE KEY") || !material.crlPem.includes("BEGIN X509 CRL")) return null;
  return keyMatchesCertificate(material) ? material : null;
}

let cached: SigningMaterial | null | undefined;
export function getSigningMaterial(): SigningMaterial | null {
  if (cached === undefined) cached = loadSigningMaterial();
  return cached;
}

/** The unsigned message that asks the printer to trust our certificate chain. */
export function trustInstallBody(material: SigningMaterial, sequenceId: string): Record<string, unknown> {
  return {
    command: "app_cert_install",
    sequence_id: sequenceId,
    app_cert: material.chainPem,
    crl: material.crlPem,
    c_type: "studio",
    c_capability: 1,
  };
}

/** First number for signed commands: the printer insists on an id of at least 2000. */
export function firstSignedSequenceId(): number {
  return 21000 + Math.floor(Math.random() * 8999);
}
