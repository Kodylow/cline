import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { injectPhoneBootstrap, type PhoneStartingPoint } from "./bootstrap";
import type { StoredPhoneDevice } from "./config";
import type { PairingResult } from "./pairing";
import { PAIRING_PAGE } from "./pairing-page";

export const PHONE_COOKIE = "cline_phone";
const COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
const MAX_PAIR_BODY_BYTES = 1_024;

const CONTENT_TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json",
	".png": "image/png",
	".svg": "image/svg+xml",
	".txt": "text/plain; charset=utf-8",
	".wasm": "application/wasm",
	".webmanifest": "application/manifest+json",
	".woff2": "font/woff2",
};

const SECURITY_HEADERS = {
	"content-security-policy": "frame-ancestors 'none'",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};

/** What an unpaired browser needs to draw the pairing page. */
const PUBLIC_FILES: ReadonlySet<string> = new Set([
	"/icon.png",
	"/icon.svg",
	"/32x32.png",
	"/manifest.webmanifest",
]);

export type PhoneHttpServer = {
	upgrade(
		req: Request,
		options: { data: { canApproveTools: true; phoneDeviceId: string } },
	): boolean;
};

export type PhoneHttpDependencies = {
	/** The only "host:port" this server answers to. */
	host: string;
	webRoot: string;
	authenticate(token: string): StoredPhoneDevice | undefined;
	redeem(code: string): PairingResult;
	/** Registers the device and returns its new secret token. */
	pair(userAgent: string): string;
	unpair(deviceId: string): void;
	startingPoint(): Promise<PhoneStartingPoint>;
	reportError(req: Request): Promise<Response>;
};

/** Exact request paths, so no request can name a file outside the export. */
export function listWebFiles(webRoot: string): Map<string, string> {
	const files = new Map<string, string>();
	for (const entry of readdirSync(webRoot, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		files.set(`/${relative(webRoot, path).split(sep).join("/")}`, path);
	}
	return files;
}

function readCookie(req: Request, name: string): string | undefined {
	for (const part of (req.headers.get("cookie") ?? "").split(";")) {
		const separator = part.indexOf("=");
		if (separator > 0 && part.slice(0, separator).trim() === name) {
			return part.slice(separator + 1).trim();
		}
	}
	return undefined;
}

function sessionCookie(token: string, maxAge: number): string {
	return `${PHONE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			...SECURITY_HEADERS,
			"cache-control": "no-store",
			"content-type": "application/json",
			...headers,
		},
	});
}

function html(body: string): Response {
	return new Response(body, {
		headers: {
			...SECURITY_HEADERS,
			"cache-control": "no-store",
			"content-type": CONTENT_TYPES[".html"],
		},
	});
}

export function createPhoneFetchHandler(deps: PhoneHttpDependencies) {
	const files = listWebFiles(deps.webRoot);
	const indexHtml = readFileSync(join(deps.webRoot, "index.html"), "utf8");
	const origin = `http://${deps.host}`;

	return async (
		req: Request,
		server: PhoneHttpServer,
	): Promise<Response | undefined> => {
		// A foreign Host means DNS rebinding: a website that points its own name
		// at this address to borrow the phone's access.
		if (req.headers.get("host")?.toLowerCase() !== deps.host) {
			return new Response("Unknown host", { status: 403 });
		}
		const { pathname } = new URL(req.url);
		const isUpgrade = pathname === "/transport";
		if (
			(isUpgrade || req.method !== "GET") &&
			req.headers.get("origin")?.toLowerCase() !== origin
		) {
			return new Response("Unknown origin", { status: 403 });
		}

		if (pathname === "/phone/pair" && req.method === "POST") {
			const body = await req.text();
			if (body.length > MAX_PAIR_BODY_BYTES) {
				return json({ error: "wrong" }, 413);
			}
			let code: unknown;
			try {
				code = (JSON.parse(body) as { code?: unknown } | null)?.code;
			} catch {
				return json({ error: "wrong" }, 400);
			}
			const result = deps.redeem(typeof code === "string" ? code : "");
			if (result !== "ok") return json({ error: result }, 403);
			const token = deps.pair(req.headers.get("user-agent") ?? "");
			return json({ ok: true }, 200, {
				"set-cookie": sessionCookie(token, COOKIE_MAX_AGE_SECONDS),
			});
		}

		const token = readCookie(req, PHONE_COOKIE);
		const device = token ? deps.authenticate(token) : undefined;

		if (req.method === "GET" && PUBLIC_FILES.has(pathname)) {
			return serveFile(files, pathname);
		}
		if (!token || !device) {
			return pathname === "/" && req.method === "GET"
				? html(PAIRING_PAGE)
				: json({ error: "not_paired" }, 401);
		}

		if (isUpgrade) {
			return server.upgrade(req, {
				data: { canApproveTools: true, phoneDeviceId: device.id },
			})
				? undefined
				: new Response("Expected a WebSocket", { status: 426 });
		}
		if (pathname === "/phone/session" && req.method === "GET") {
			return json({ ok: true });
		}
		if (pathname === "/phone/unpair" && req.method === "POST") {
			deps.unpair(device.id);
			return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
		}
		if (pathname === "/telemetry/error" && req.method === "POST") {
			return await deps.reportError(req);
		}
		if (req.method !== "GET") {
			return new Response("Method not allowed", { status: 405 });
		}
		if (pathname === "/") {
			const start = await deps.startingPoint();
			const response = html(injectPhoneBootstrap(indexHtml, start));
			// Keeps a phone in regular use paired.
			response.headers.set(
				"set-cookie",
				sessionCookie(token, COOKIE_MAX_AGE_SECONDS),
			);
			return response;
		}
		return serveFile(files, pathname);
	};
}

function serveFile(files: Map<string, string>, pathname: string): Response {
	const path = files.get(pathname);
	if (!path) return new Response("Not found", { status: 404 });
	return new Response(readFileSync(path), {
		headers: {
			...SECURITY_HEADERS,
			// Next.js puts a content hash in these names.
			"cache-control": pathname.startsWith("/_next/static/")
				? "private, max-age=31536000, immutable"
				: "no-cache",
			"content-type":
				CONTENT_TYPES[extname(path)] ?? "application/octet-stream",
		},
	});
}
