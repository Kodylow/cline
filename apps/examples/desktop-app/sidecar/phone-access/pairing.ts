import { randomInt, timingSafeEqual } from "node:crypto";

// No 0/O or 1/I/L, so a code can be read off a screen and typed.
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 5 * 60_000;
export const MAX_PAIRING_ATTEMPTS = 5;

export type PairingResult = "ok" | "wrong" | "expired";

/** Drops the separator and case a person may add or change when typing. */
export function normalizePairingCode(value: string): string {
	return value.replace(/[\s-]/g, "").toUpperCase();
}

/**
 * One live single-use code. Issuing a new code replaces the previous one, and
 * a few wrong guesses discard it, so the code space cannot be searched.
 */
export class PairingCode {
	private current: {
		code: string;
		expiresAt: number;
		attempts: number;
	} | null = null;

	constructor(private readonly now: () => number = Date.now) {}

	issue(): { code: string; expiresAt: number } {
		const code = Array.from(
			{ length: CODE_LENGTH },
			() => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
		).join("");
		const expiresAt = this.now() + PAIRING_TTL_MS;
		this.current = { code, expiresAt, attempts: 0 };
		return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
	}

	cancel(): void {
		this.current = null;
	}

	redeem(candidate: string): PairingResult {
		const current = this.current;
		if (!current || this.now() >= current.expiresAt) {
			this.current = null;
			return "expired";
		}
		const given = Buffer.from(normalizePairingCode(candidate));
		const expected = Buffer.from(current.code);
		if (given.length === expected.length && timingSafeEqual(given, expected)) {
			this.current = null;
			return "ok";
		}
		current.attempts += 1;
		if (current.attempts >= MAX_PAIRING_ATTEMPTS) {
			this.current = null;
			return "expired";
		}
		return "wrong";
	}
}
