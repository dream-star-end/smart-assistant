// Byte-level WeChat V3 wire format. Header construction, timestamp,
// certificate selection and error handling remain in the payment client.
import { createDecipheriv, createSign, createVerify } from "node:crypto";

export function signPaymentMessage(message: string, privateKeyPem: string): string {
  return createSign("RSA-SHA256")
    .update(message, "utf8")
    .sign(privateKeyPem, "base64");
}

export function verifyPaymentMessage(
  messageBuf: Buffer, publicKeyPem: string, signatureBase64: string,
): boolean {
  return createVerify("RSA-SHA256")
    .update(messageBuf)
    .verify(publicKeyPem, signatureBase64, "base64");
}

export function openPaymentResource(
  key: Buffer, nonce: string, authTag: Buffer, encrypted: Buffer, associatedData: string,
): Buffer {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(nonce, "utf8"),
  );
  decipher.setAuthTag(authTag);
  if (associatedData) {
    decipher.setAAD(Buffer.from(associatedData, "utf8"));
  }
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return plain;
}
