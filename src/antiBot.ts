const CHALLENGE_PATTERNS = [
  /captcha/i,
  /cf-challenge/i,
  /verify you are human/i,
  /access denied/i,
  /are you a robot/i,
  /security check/i,
  /unusual traffic/i,
  /attention required/i
];

export function isAntiBotText(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return CHALLENGE_PATTERNS.some((pattern) => pattern.test(value));
}

export function inferBlockedReason(text: string | undefined): string | undefined {
  if (!text) {
    return undefined;
  }
  if (isAntiBotText(text)) {
    return "anti_bot_challenge";
  }
  return undefined;
}
