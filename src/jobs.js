import { MINION_LOOK, IMAGE_SCENES, IMAGE_STYLES, IMAGE_COMPOSITIONS, QUOTE_LENSES, QUOTE_VOICES } from './prompts.js';
import { NZ, nzDateKey, nzDayOfYear, nzLongDate, nzSeason, subjectFor } from './time.js';

const RESEND_API = 'https://api.resend.com';
const HEALTHCHECK_API = 'https://hc-ping.com';
const IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
// flux-1-schnell is distilled for few steps: default 4, documented max 8.
// More steps cost neurons and latency without improving the image.
const IMAGE_STEPS = 4;
const IMAGE_ATTEMPTS = 3;
// A real JPEG usually lands well above this; the blank output we saw
// was ~1KB. Small files are near-certainly blank/near-black.
const MIN_IMAGE_BYTES = 8 * 1024;
const SENT_TTL_SECONDS = 604_800;
// Objects are public and served straight off the bucket's custom domain, so the
// key IS the public path. A date key gives each day a distinct immutable URL,
// which is what defeats Gmail's per-URL image cache.
const imageKey = date => `${date}.jpg`;

export async function fetchWithRetry(url, maxRetries = 3, options = {}) {
	let lastError;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (attempt > 0) {
			const delayMs = 1000 * 2 ** (attempt - 1);
			console.warn(`Retry attempt ${attempt} after ${delayMs}ms...`);
			await new Promise(resolve => setTimeout(resolve, delayMs));
		}
		try {
			const response = await fetch(url, options);
			if (response.ok) return response;
			const body = await response.text().catch(() => '');
			if (response.status === 429 || response.status >= 500) {
				lastError = new Error(`HTTP ${response.status} from ${url}: ${body.slice(0, 200)}`);
				continue;
			}
			// Flagged rather than detected by message prefix: retriable and fatal
			// errors otherwise read identically and get misclassified.
			throw Object.assign(new Error(`HTTP ${response.status} from ${url}: ${body.slice(0, 200)}`), { fatal: true });
		} catch (err) {
			if (err.fatal) throw err;
			lastError = err;
			console.warn(`Network error (attempt ${attempt + 1}): ${err.message}${err.cause ? ` — ${err.cause.message}` : ''}`);
		}
	}
	throw lastError;
}

// Days since 1970-01-01 for the NZ calendar date. Unlike nzDayOfYear this never
// resets in January, so the image part cycles don't line up again every year.
export function nzDayNumber(now) {
	const [year, month, day] = nzDateKey(now).split('-').map(Number);
	return Math.floor(Date.UTC(year, month - 1, day) / 864e5);
}

// Step through a list by a stride that shares no factor with its length: every
// entry still comes up once per cycle, but neighbouring days no longer follow
// list order. Keep each stride coprime with its list's length (5 with 17, 5 with
// 13, 3 with 7), and re-check the strides if you add or remove entries.
const pick = (list, n, stride) => list[(n * stride) % list.length];

// Scene, style and composition each cycle on their own list length (17, 13, 7:
// coprime), so the same combination takes 1547 days to come round again.
export function getImageParts(now) {
	const n = nzDayNumber(now);
	return {
		scene: pick(IMAGE_SCENES, n, 5),
		style: pick(IMAGE_STYLES, n, 5),
		composition: pick(IMAGE_COMPOSITIONS, n, 3),
	};
}

export function getDailyPrompt(now) {
	const { scene, style, composition } = getImageParts(now);
	return `A Minion (${MINION_LOOK}) ${scene}, ${composition}, ${style}.`;
}

// Single source for the day's angle and voice, so the prompt and the log line
// can never disagree about what was actually sent.
export function getQuoteAngle(now) {
	const day = nzDayOfYear(now);
	return {
		lens: QUOTE_LENSES[day % QUOTE_LENSES.length],
		// offset so voice and lens don't cycle in lockstep
		voice: QUOTE_VOICES[(day * 7 + 3) % QUOTE_VOICES.length],
	};
}

export function getDailyQuotePrompt(now) {
	const { lens, voice } = getQuoteAngle(now);

	return `Write one original piece of wisdom for ${nzLongDate(now)}. It is ${nzSeason(now)} in the Southern Hemisphere.
		Today's angle: ${lens}.
		Today's voice: ${voice}.

		Rules:
		- One or two short sentences, max 22 words total
		- Aphoristic: compressed, balanced, memorable. Contrast, parallel structure, or a conditional ("When... then...") work well
		- A timeless truth or piece of counsel, not a described scene. Do not narrate an action ("you shut down your laptop")
		- Wise and calm, never preachy, never cutesy
		- Keep the angle's subject recognisable, but state it as a universal principle, not a specific task
		- No sensory scene-setting: no light, weather, sounds or physical sensations
		- Do not use these images: roots, seeds, soil, gardens, dawn, morning light, canvases, inner light, inner fire, rivers, mountains, journeys, unshakeable anything
		- No "believe in yourself", "you are enough", or "the journey" phrasing
		- Do not imitate or name any real person; capture the voice only
		- Stand alone: no author, no quotation marks, no preamble
		- Do not mention New Zealand, Aotearoa, any city or town, or the hemisphere. If the season matters, it is ${nzSeason(now)}

		Bad (scene-setting, reads like fiction): "With a satisfied click, you shut down your laptop, letting the warmth of the evening envelop your weary edges."
		Bad (generic poster): "Every step forward is a victory worth celebrating."
		Good (Confucian): "The one who asks for help early spends less than the one who is too proud to ask."
		Good (paradox): "Rest taken without guilt restores more than rest taken in worry."
		Good (Yoda, light): "Finish the small thing you must. Free, your mind becomes."

		Output only the quote text.`
		.replace(/^\t{2}/gm, '')
		.trim();
}

// Workers AI chat models don't share one output shape: older ones return
// { response }, newer ones return an OpenAI-style chat completion. Accept both,
// and strip any reasoning block that leaks into the visible text.
export function extractQuote(result) {
	if (typeof result === 'string') return clean(result);
	const choice = result?.choices?.[0];
	let text = choice?.message?.content ?? result?.response ?? '';
	if (Array.isArray(text)) text = text.map(part => part?.text ?? '').join('');
	return clean(typeof text === 'string' ? text : '');
}

function clean(text) {
	return text
		.replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
		.replace(/<think>[\s\S]*?<\/think>/g, '')
		.trim();
}

export async function getZenQuote() {
	// A rate-limited ZenQuotes response is a structurally valid quote array
	// attributed to zenquotes.io, so an ok status is not enough to trust the
	// payload — without this guard "Too many requests" gets emailed as the quote.
	// The limit is 5 requests per 30s per IP and Workers egress from shared
	// Cloudflare addresses, so waiting out the window matters more here than it
	// did on a GitHub runner.
	for (let attempt = 0; attempt < 3; attempt++) {
		if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 30_000));
		const response = await fetchWithRetry('https://zenquotes.io/api/random');
		const [first] = await response.json();
		const quote = first?.q;
		const author = first?.a;
		if (quote && author && author !== 'zenquotes.io') return { quote, author };
		console.warn('ZenQuotes returned a rate-limit placeholder, waiting out the window...');
	}
	throw new Error('ZenQuotes rate-limited on every attempt.');
}

export async function getQuote(env, now = new Date()) {
	const source = await getZenQuote();
	// const { lens, voice } = getQuoteAngle(now);
	// console.log(`Quote angle: ${lens} | voice: ${voice}`);
	console.log(`Rewriting ZenQuotes source by ${source.author}: "${source.quote}"`);
	const result = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
		messages: [
			{
				role: 'system',
				content: 'You rewrite an existing idea in natural, memorable language. Preserve the meaning and attribution context. Never add an attribution, quotation marks, preamble, or new claim.',
			},
			{
				role: 'user',
				content: `Rewrite the following quote in your own words.

Rules:
- Preserve its original meaning.
- Make it one or two short sentences, at most 22 words total.
- Use clear, calm, aphoristic language.
- Do not copy distinctive phrases or sentence structure from the source.
- Do not claim to be the original author.
- Do not repeat or mention the author's name.
- Output only the rewritten quote text.

Source quote: "${source.quote}"`,
			},
		],
		// Gemma 4 thinks by default (chat_template_kwargs.enable_thinking defaults to
		// true). With thinking on it burned the whole token limit, 400 and then 2000,
		// and returned no visible text (finish_reason=length). A quote needs no
		// reasoning, so turn it off and keep a modest cap as a runaway guard.
		chat_template_kwargs: { enable_thinking: false },
		max_completion_tokens: 600,
		temperature: 0.95,
	});
	const finish = result?.choices?.[0]?.finish_reason;
	console.log(`Quote message keys: ${Object.keys(result?.choices?.[0]?.message ?? {}).join(',')}`);
	const usage = result?.usage;
	console.log(`Quote model: finish_reason=${finish} prompt_tokens=${usage?.prompt_tokens} completion_tokens=${usage?.completion_tokens} reasoning_tokens=${usage?.completion_tokens_details?.reasoning_tokens ?? 0}`);
	const quote = extractQuote(result);
	if (!quote) {
		const shape = typeof result === 'object' && result ? Object.keys(result).join(',') : typeof result;
		throw new Error(`Cloudflare AI returned empty rewritten quote (finish_reason: ${finish}, output keys: ${shape}).`);
	}
	return { quote, author: source.author };
}

// Replaces sharp().metadata(). Reads dimensions straight out of the container
// header so the email's height attribute and the served Content-Type agree even
// if the model starts returning a different format.
export function imageInfo(bytes) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.length > 24 && view.getUint32(0) === 0x89504e47) {
		return { contentType: 'image/png', width: view.getUint32(16), height: view.getUint32(20) };
	}
	if (bytes.length > 4 && view.getUint16(0) === 0xffd8) {
		let offset = 2;
		while (offset + 9 < bytes.length && view.getUint8(offset) === 0xff) {
			const marker = view.getUint8(offset + 1);
			// SOF0/1/2/3/5..7/9..11/13..15 carry the frame dimensions; c4, c8 and cc
			// are Huffman/arithmetic tables that happen to sit in the same range.
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return { contentType: 'image/jpeg', height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
			}
			offset += 2 + view.getUint16(offset + 2);
		}
		return { contentType: 'image/jpeg', width: 1024, height: 1024 };
	}
	return { contentType: 'image/jpeg', width: 1024, height: 1024 };
}

// sharp cannot run on Workers and a WASM encoder would blow the 10ms CPU limit,
// so resizing happens in the Images binding, outside the CPU budget. A failure
// here must never cost us the day's email — we just ship a larger image.
export async function shrink(bytes, env) {
	if (!env.IMAGES) {
		console.warn('No IMAGES binding — serving the generated image unresized.');
		return bytes;
	}
	try {
		// input() takes a ReadableStream. Handing it an ArrayBuffer instead fails
		// deep inside the binding with "Cannot read properties of undefined
		// (reading 'font')", which reads like a bug rather than a type error.
		const result = await env.IMAGES.input(new Response(bytes).body)
			.transform({ width: 600 })
			.output({ format: 'image/jpeg', quality: 70 });
		const shrunk = new Uint8Array(await result.response().arrayBuffer());
		console.log(`Images transform: ${bytes.length} -> ${shrunk.length} bytes`);
		return shrunk;
	} catch (err) {
		console.warn(`Images transform failed (${err.message}) — serving unresized.`);
		return bytes;
	}
}

// flux-1-schnell returns { image: <base64 string> }, not image bytes. Passing
// that object to `new Response(result)` stringifies it to "[object Object]"
// (15 bytes), which the size check then reads as a blank image on every attempt.
// Returns null when the output has no usable image field so the caller can
// treat it as a failed attempt and retry.
export function decodeImage(result) {
	if (typeof result?.image !== 'string' || !result.image) return null;
	const binary = atob(result.image);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export async function generateImage(prompt, env) {
	for (let attempt = 1; attempt <= IMAGE_ATTEMPTS; attempt++) {
		const result = await env.AI.run(IMAGE_MODEL, { prompt, steps: IMAGE_STEPS });
		const raw = decodeImage(result);
		if (!raw) {
			const shape = typeof result === 'object' && result ? Object.keys(result).join(',') : typeof result;
			console.warn(`No image field in model output on attempt ${attempt} (got: ${shape}) — regenerating.`);
			continue;
		}
		const bytes = await shrink(raw, env);
		if (bytes.length >= MIN_IMAGE_BYTES) return { bytes, ...imageInfo(bytes) };
		console.warn(`Blank/suspicious image on attempt ${attempt} (${bytes.length} bytes) — regenerating.`);
	}
	throw new Error(`No usable image after ${IMAGE_ATTEMPTS} attempts.`);
}

export async function ensureContent(date, now, env) {
	const existing = await readContent(date, env);
	if (existing) return existing;

	const key = imageKey(date);
	// head() transfers no body and is strongly consistent, so a retry after a
	// failed quote fetch reuses the image instead of paying to regenerate it.
	const existingImage = await env.BUCKET.head(key);
	let meta;
	if (existingImage) {
		console.log(`Reusing ${key} from an earlier attempt.`);
		meta = {
			contentType: existingImage.httpMetadata?.contentType ?? 'image/jpeg',
			width: Number(existingImage.customMetadata?.width) || null,
			height: Number(existingImage.customMetadata?.height) || null,
			bytes: existingImage.size,
		};
	} else {
		const prompt = getDailyPrompt(now);
		console.log(`Generating image for prompt: ${prompt}`);
		const { bytes, contentType, width, height } = await generateImage(prompt, env);
		// Cache headers are baked into the object, because nothing of ours runs at
		// serve time to add them — Cloudflare hands the object straight to the
		// mail client.
		await env.BUCKET.put(key, bytes, {
			httpMetadata: { contentType, cacheControl: 'public, max-age=31536000, immutable' },
			customMetadata: { width: String(width), height: String(height) },
		});
		meta = { contentType, width, height, bytes: bytes.length };
		console.log(`Stored ${key} (${meta.bytes} bytes, ${width}x${height})`);
	}

	console.log('Fetching quote...');
	const { quote } = await getQuote(env, now);

	// content: is the readiness marker and is written last, so a failed quote
	// fetch never leaves a half-ready day that the send path would trust.
	const content = { date, quote, contentType: meta.contentType, width: meta.width, height: meta.height };
	await env.INSPO.put(`content:${date}`, JSON.stringify(content));
	console.log(`Stored content:${date}: "${quote}"`);
	return content;
}

export function imageUrl(date, env) {
	return `${env.IMAGE_BASE_URL}/${imageKey(date)}`;
}

export function headImage(date, env) {
	return env.BUCKET.head(imageKey(date));
}

export function readContent(date, env) {
	return env.INSPO.get(`content:${date}`, 'json');
}

export function renderEmail(content, env) {
	const imageSrc = imageUrl(content.date, env);
	const heightAttr = content.height ? ` height="${content.height}"` : '';
	return `
    <div style="font-family: sans-serif; max-width: 700px; margin: 0 auto;">
      <img src="${imageSrc}" alt="Daily minion" width="600"${heightAttr} style="max-width: 100%; height: auto; border-radius: 8px; display: block; margin: 0 auto;" />
      <p style="font-size: 20px; color: #333; margin: 24px 0 8px;">"${content.quote}"</p>
    </div>
  `;
}

// The one send path. runHour, the catch-up path and the admin route all come
// through here; nothing calls sendBroadcast directly.
export async function deliver(region, content, now, env) {
	if (env.SEND_MODE === 'off') {
		console.log(`SEND_MODE=off — not sending ${region.key}.`);
		return { skipped: true };
	}
	if (env.SEND_MODE === 'test') return sendTest(region, content, now, env);
	if (env.SEND_MODE === 'live') return sendBroadcast(region, content, now, env);
	throw new Error(`Unknown SEND_MODE "${env.SEND_MODE}" — expected off, test or live.`);
}

async function sendBroadcast(region, content, now, env) {
	// Asserted here as well as in deliver(), so that no future call path can
	// reach an audience while the worker is in test mode.
	if (env.SEND_MODE !== 'live') throw new Error(`Refusing to broadcast: SEND_MODE is "${env.SEND_MODE}".`);
	const audienceId = env[region.audienceEnvVar];
	if (!audienceId) throw new Error(`Missing ${region.audienceEnvVar}.`);

	const subject = subjectFor(region, now);
	console.log(`Broadcasting ${region.key}: ${subject}`);
	const response = await fetchWithRetry(`${RESEND_API}/broadcasts`, 3, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${env.RESEND_API_KEY}`,
			'Content-Type': 'application/json',
			// Create-and-send is a single call, so one key makes the whole
			// broadcast replay-safe — including when a response is lost and the
			// next hour retries a send that already went out.
			'Idempotency-Key': `inspo-${region.key}-${content.date}`,
		},
		// Audiences were renamed to Segments, but the two fields are mutually
		// exclusive: sending both is a fatal 422 ("Either `segment_id` or
		// `audience_id` may be provided, but not both"). RESEND_AUDIENCE_ID_* holds
		// ids from Resend → Audiences, so audience_id is the one that matches them.
		body: JSON.stringify({
			audience_id: audienceId,
			from: env.SENDER_EMAIL,
			subject,
			html: renderEmail(content, env),
			send: true,
		}),
	});
	const { id } = await response.json();
	console.log(`Broadcast ${region.key} created: ${id}`);
	return { broadcastId: id };
}

// The recipient is deliberately not a parameter: a test send can only ever reach
// TEST_EMAIL, so there is no address to mistype and no way to use the admin
// route to mail anyone else.
export async function sendTest(region, content, now, env) {
	if (!env.TEST_EMAIL) throw new Error('Missing TEST_EMAIL — refusing to send in test mode.');
	const subject = `[TEST] ${subjectFor(region, now)}`;
	console.log(`Test send (${region.key}) to ${env.TEST_EMAIL}: ${subject}`);
	const response = await fetchWithRetry(`${RESEND_API}/emails`, 3, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${env.RESEND_API_KEY}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			from: env.SENDER_EMAIL,
			to: [env.TEST_EMAIL],
			subject,
			html: renderEmail(content, env),
		}),
	});
	const { id } = await response.json();
	return { testEmailId: id, test: true };
}

export function wasSent(region, date, env) {
	return env.INSPO.get(`sent:${region.key}:${date}`, 'json');
}

export async function markSent(region, date, result, env) {
	// A test send must never suppress the real broadcast for the same day.
	if (result.test || result.skipped) return;
	const record = { broadcastId: result.broadcastId, at: new Date().toISOString() };
	await env.INSPO.put(`sent:${region.key}:${date}`, JSON.stringify(record), { expirationTtl: SENT_TTL_SECONDS });
}

export async function ping(env, slug, { fail = false, body = '' } = {}) {
	if (!env.HEALTHCHECK_PING_KEY) return;
	// create=1 auto-provisions the check on its first ping. Without it healthchecks
	// 404s an unknown slug, and since a 404 is a perfectly good HTTP response the
	// monitoring would silently never exist — so the status gets checked too.
	const url = `${HEALTHCHECK_API}/${env.HEALTHCHECK_PING_KEY}/${slug}${fail ? '/fail' : ''}?create=1`;
	try {
		const response = await fetch(url, { method: 'POST', body });
		if (!response.ok) console.warn(`Healthcheck ping ${slug} returned HTTP ${response.status}.`);
	} catch (err) {
		console.warn(`Healthcheck ping failed: ${err.message}`);
	}
}

export { NZ };