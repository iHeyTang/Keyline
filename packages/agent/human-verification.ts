// Shared by the desktop agent and the web bridge. Only render inline PNGs
// from a declared challenge, including when using a custom cloud server.
export interface HumanChallenge {
  id: string;
  image: string;
  expiresAt: number;
}

export interface HumanAnswer {
  id: string;
  answer: string;
}

export function readChallenge(status: number, body: Record<string, unknown>): HumanChallenge | undefined {
  if (status !== 403 || body.code !== "HUMAN_VERIFICATION_REQUIRED") return;
  const value = body.challenge as Partial<HumanChallenge> | undefined;
  if (typeof value?.id !== "string" || !value.id || value.id.length > 128
    || typeof value.image !== "string" || value.image.length > 256_000
    || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(value.image)
    || typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt)) return;
  return { id: value.id, image: value.image, expiresAt: value.expiresAt };
}

export function readHumanAnswer(value: unknown): HumanAnswer | undefined {
  if (value === undefined) return;
  const input = value as Partial<HumanAnswer>;
  if (typeof input?.id !== "string" || !input.id || input.id.length > 128
    || typeof input.answer !== "string" || !/^\d{5}$/.test(input.answer)) {
    throw new Error("请输入图片中的 5 位数字。");
  }
  return { id: input.id, answer: input.answer };
}
