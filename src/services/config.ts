// Central place for secrets. Refuse to run with a missing or placeholder JWT secret,
// because anyone who knows the fallback value could forge login tokens.
const PLACEHOLDERS = new Set(['', 'change-me', 'change-this-to-a-long-random-secret-string']);

function requireSecret(name: string): string {
  const value = (process.env[name] || '').trim();
  if (PLACEHOLDERS.has(value)) {
    throw new Error(`${name} is missing or still a placeholder. Set it to a random string of 32+ characters.`);
  }
  if (value.length < 32) {
    console.warn(`[SECURITY] ${name} is shorter than 32 characters. Replace it with a longer random value (openssl rand -hex 32).`);
  }
  return value;
}

let cached: { jwtSecret: string; otpSecret: string } | null = null;

export function getSecrets() {
  if (!cached) {
    const jwtSecret = requireSecret('JWT_SECRET');
    const otp = (process.env.OTP_SECRET || '').trim();
    cached = { jwtSecret, otpSecret: otp.length >= 32 ? otp : jwtSecret };
  }
  return cached;
}
