/**
 * The page an unpaired browser gets. It is self-contained so nothing of the
 * app is served before pairing, and it takes the code from the QR link's
 * fragment (which browsers never send to a server) or from the form.
 */
export const PAIRING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Connect to Cline</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<style>
:root { color-scheme: light dark; --bg:#faf9ff; --fg:#1b1a22; --muted:#5f5d6b; --line:#d6d3e4; --accent:#6d5bd0; --error:#b3261e; }
@media (prefers-color-scheme: dark) { :root { --bg:#131217; --fg:#f1f0f6; --muted:#a5a2b3; --line:#3a3746; --accent:#a99bf5; --error:#ffb4ab; } }
* { box-sizing: border-box; }
body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:var(--bg); color:var(--fg); font:17px/1.45 system-ui, sans-serif; }
main { width:100%; max-width:340px; }
img { width:52px; height:52px; border-radius:12px; }
h1 { font-size:24px; line-height:1.2; margin:20px 0 8px; }
p { margin:0 0 20px; color:var(--muted); }
label { display:block; font-weight:600; margin-bottom:8px; }
input { width:100%; height:54px; padding:0 14px; border:1px solid var(--line); border-radius:12px; background:transparent; color:inherit; font:600 22px ui-monospace, monospace; letter-spacing:.08em; text-transform:uppercase; }
button { width:100%; height:50px; margin-top:12px; border:0; border-radius:12px; background:var(--accent); color:var(--bg); font:600 17px system-ui, sans-serif; }
button:disabled { opacity:.6; }
:focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
[role=alert] { min-height:24px; margin:12px 0 0; color:var(--error); font-size:15px; }
</style>
</head>
<body>
<main>
<img src="/icon.png" alt="">
<h1>Connect to Cline</h1>
<p>On your computer, open Cline and go to Settings, then Phone. Choose Pair a phone to get a code.</p>
<form>
<label for="code">Pairing code</label>
<input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="ABCD-EFGH" required>
<button type="submit">Connect</button>
<div role="alert"></div>
</form>
</main>
<script>
(() => {
	const form = document.querySelector("form");
	const input = form.elements.code;
	const button = form.querySelector("button");
	const alert = form.querySelector("[role=alert]");
	const messages = {
		wrong: "That code doesn't match. Check it and try again.",
		expired: "That code has expired. Get a new one on your computer.",
	};
	async function pair(code) {
		button.disabled = true;
		button.textContent = "Connecting…";
		alert.textContent = "";
		try {
			const response = await fetch("/phone/pair", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code }),
			});
			if (response.ok) {
				location.replace("/");
				return;
			}
			const body = await response.json().catch(() => ({}));
			alert.textContent = messages[body.error] || "Couldn't connect. Try again.";
		} catch {
			alert.textContent = "Can't reach your computer. Check that it's awake and on the same network.";
		}
		button.disabled = false;
		button.textContent = "Connect";
	}
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		pair(input.value);
	});
	const linked = new URLSearchParams(location.hash.slice(1)).get("pair");
	if (linked) {
		history.replaceState(null, "", "/");
		input.value = linked;
		pair(linked);
	}
})();
</script>
</body>
</html>
`;
