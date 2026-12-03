// GSM 03.38 default alphabet and extension table. ESC is part of the encoding,
// not a standalone character in a message.
const gsmBasic = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ'
  + ' !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§'
  + '¿abcdefghijklmnopqrstuvwxyzäöñüà');
const gsmExtension = new Set('\f^{}\\[~]|€');
const bodyLimit = 1600;

export type RenderedSms =
  | { readonly status: 'RENDERED'; readonly body: string;
      readonly encoding: 'GSM-7' | 'UCS-2'; readonly estimatedSegments: number }
  | { readonly status: 'TOO_LONG' };

/** R-05 Body budget plus standard SMS segment estimate (Smart Encoding off).
 * A multipart segment cannot split a GSM escape sequence or UTF-16 pair.
 * The estimate is in-memory only; V-05 verifies actual limits and billing. */
export function checkSmsBody(body: string): RenderedSms {
  if (/[\uD800-\uDFFF]/u.test(body)) throw new Error('SMS_BODY_INVALID');
  const characters = Array.from(body);
  if (characters.length > bodyLimit || body.length > bodyLimit) return { status: 'TOO_LONG' };

  const isGsm = characters.every((char) => gsmBasic.has(char) || gsmExtension.has(char));
  const widths = isGsm
    ? characters.map((char) => gsmExtension.has(char) ? 2 : 1)
    : characters.map((char) => char.length);
  const units = widths.reduce((total, width) => total + width, 0);
  const singleLimit = isGsm ? 160 : 70;
  const multipartLimit = isGsm ? 153 : 67;
  let estimatedSegments = units === 0 ? 0 : 1;
  if (units > singleLimit) {
    let used = 0;
    for (const width of widths) {
      if (used + width > multipartLimit) {
        estimatedSegments += 1;
        used = 0;
      }
      used += width;
    }
  }
  return { status: 'RENDERED', body, encoding: isGsm ? 'GSM-7' : 'UCS-2', estimatedSegments };
}
