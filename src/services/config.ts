// Central place for secrets. Refuse to run with a missing or placeholder JWT secret,
// because anyone who knows the fallback value could forge login tokens.
const PLACEHOLDERS = new Set(['', 'change-me', 'change-this-to-a-long-random-secret-string']);

function requireSecret(name: string): string {
  const value = (process.env[name] || '').trim();
  if (PLACEHOLDERS.has(value) || value.length < 32) {
    throw new Error(`${name} must be set to a random string of at least 32 characters.`);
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
