import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { EgressPolicy, browserProxy, safeFetch, type SafeFetchOptions } from "./egress.js";
import { fetchFileMetadata, parseFileMetadata, serializeFileMetadata } from "./file-monitor.js";
import { normalizeText } from "./text-comparison.js";
import { locate, runSteps, StepFailure, warningCode, type BrowserStep } from "./browser-steps.js";
import { AttentionFailure, detectAttention } from "./attention.js";
import {
  CaptureFailure,
  captureFailure,
  type CaptureStage,
  type CaptureTimings,
  HttpError,
  WorkerFatalError,
  ChromiumCoordinationLost,
} from "./errors.js";
import { checkDimensions, pngDimensions } from "./image.js";
import type { Config } from "./config.js";
import { effectiveCaptureTimeout } from "./capture-timeout.js";
import { stableJSON, selectJsonFields, type JsonArrayOrder } from "./json-fields.js";
import { jinaReaderText } from "./jina-reader.js";
import { applySelectedTextRule, readableJinaLines, type SelectedTextRule } from "./selected-text.js";
import { captureAreaSchema, cropCaptureArea, type CaptureArea } from "./capture-area.js";
import { browserViewport, dismissCookieConsent, installBrowserRouting, observeMainFrameStatus } from "./browser-experience.js";
export type Monitor = {
  id: string;
  user_id: string;
  name: string;
  url: string;
  kind: "browser" | "html" | "api" | "file";
  json_paths?: string[];
  json_array_order?: JsonArrayOrder;
  file_baseline?: string | null;
  text_enabled: boolean;
  text_direction?: "added" | "removed" | "both";
  text_source?: "direct" | "jina" | "markdown_new";
  markdown_render?: "auto" | "browser";
  extraction_mode?: "full_text" | "selected_text" | "keyword_presence";
  keyword?: string | null;
  extraction_rule?: SelectedTextRule | null;
  visual_enabled: boolean;
  selector: string;
  selector_type: "css" | "xpath";
  ignore_selectors: string[];
  mask_selectors: string[];
  ignore_text: string[];
  normalize_whitespace: boolean;
  ignore_case: boolean;
  capture_mode: "viewport" | "full_page" | "element" | "selected_area";
  capture_area?: CaptureArea | null;
  capture_selector: string;
  capture_selector_type?: "css" | "xpath";
  browser_steps?: BrowserStep[];
  step_budget_ms?: number;
  private_values?: Record<string, string>;
  paused?: boolean;
  monitor_state?: string;
  notify_failures?: boolean;
  failure_alert_mode?: "off" | "first_or_persistent" | "every";
  notify_attention?: boolean;
  notification_enabled?: boolean;
  muted_until?: string | null;
  notification_cooldown_seconds?: number;
  notification_mode?: "immediate" | "digest";
  digest_window_seconds?: number;
  visual_threshold: string;
  pixel_threshold: string;
  interval_seconds: number;
  baseline_id: string | null;
  latest_capture_id: string | null;
  browser_text_extraction_version?: number;
  failure_count: number;
  capture_timeout_ms?: number | null;
  monitor_http_error_pages?: boolean;
  disable_javascript?: boolean;
  block_ads_trackers?: boolean;
  cookie_banner_handling?: boolean;
  wait_before_capture_ms?: 0 | 2000 | 5000 | 10000;
  mobile_view?: boolean;
};
export type Capture = {
  text: string | null;
  screenshot: Buffer | null;
  http_status?: number;
  warning?: string;
  // Numeric-only stage timings; the engine persists this bounded diagnostic
  // map without URLs, selectors, page content, or raw provider errors.
  timings?: CaptureTimings;
};

export const CAPTURE_CLEANUP_TIMEOUT_MS = 5_000;
const CAPTURE_STABILITY_CSS = "* { animation: none !important; transition: none !important; caret-color: transparent !important; }";

// page.addStyleTag waits for a page JavaScript execution context. Chromium
// intentionally never creates that context when javaScriptEnabled=false, so
// the otherwise harmless stability injection can wait until the capture
// deadline. CDP's CSS domain operates on the inspected document without
// enabling page JavaScript and preserves the same screenshot semantics.
export async function installCaptureStabilityStyle(context: BrowserContext, page: Page, javaScriptDisabled = false) {
  if (!javaScriptDisabled) {
    await page.addStyleTag({ content: CAPTURE_STABILITY_CSS });
    return;
  }
  const session = await context.newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { frameTree } = await session.send("Page.getFrameTree");
    const { styleSheetId } = await session.send("CSS.createStyleSheet", { frameId: frameTree.frame.id });
    await session.send("CSS.setStyleSheetText", { styleSheetId, text: CAPTURE_STABILITY_CSS });
  } finally {
    await session.detach().catch(() => {});
  }
}

export async function closeWithDeadline(close: (() => Promise<void>) | undefined, timeoutMs = CAPTURE_CLEANUP_TIMEOUT_MS): Promise<boolean> {
  if (!close) return true;
  let timer: NodeJS.Timeout | undefined;
  const closing = Promise.resolve().then(close);
  void closing.catch(() => {});
  try {
    return await Promise.race([
      closing.then(() => true, () => false),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

export function shouldBypassJinaCache(m: Pick<Monitor, "text_source" | "extraction_mode">) {
  return m.text_source === "jina" && m.extraction_mode === "selected_text";
}

export function jinaReaderFetchOptions(m: Pick<Monitor, "text_source" | "extraction_mode">): SafeFetchOptions {
  return { jinaNoCache: shouldBypassJinaCache(m) };
}

function fetchJinaReader(m: Pick<Monitor, "url" | "text_source" | "extraction_mode">, policy: EgressPolicy, timeout: number) {
  return safeFetch(`https://r.jina.ai/${m.url}`, policy, timeout, 2_000_000, jinaReaderFetchOptions(m));
}
export function parseMarkdownNewResponse(body: Buffer, contentType: string) {
  const raw=body.toString("utf8");
  let text: unknown=raw;
  if (/json/i.test(contentType)) {
    let value: unknown;
    try { value=JSON.parse(raw); } catch { throw new HttpError(422,"markdown.new returned invalid JSON. Keep the existing baseline and retry."); }
    text=typeof value === "string" ? value : value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string,unknown>).markdown ?? (value as Record<string,unknown>).text ?? (value as Record<string,unknown>).content : undefined;
  }
  if (typeof text !== "string") throw new HttpError(422,"markdown.new returned invalid content. Keep the existing baseline and retry.");
  return validateJinaReaderContent(Buffer.from(text));
}
export async function fetchMarkdownNew(m: Pick<Monitor, "url" | "markdown_render">, policy: EgressPolicy, timeout: number) {
  await policy.target(m.url);
  const body=JSON.stringify({url:m.url,method:m.markdown_render??"auto"});
  const response=await safeFetch("https://markdown.new/",policy,timeout,2_000_000,{markdownNewBody:body});
  if (response.status === 402) throw new HttpError(422,"markdown.new free allowance may be exhausted or paid access may be required.");
  if (response.status === 429) throw new HttpError(422,"markdown.new may be rate limited or its quota exceeded.");
  if (response.status >= 500) throw new HttpError(422,"markdown.new may be temporarily unavailable.");
  if (response.status < 200 || response.status >= 300) throw new HttpError(422,`markdown.new returned HTTP ${response.status}.`);
  return parseMarkdownNewResponse(response.body,response.contentType);
}

async function cdpScreenshot(context: BrowserContext, page: Page, clip?: { x: number; y: number; width: number; height: number }) {
  const cdp = await context.newCDPSession(page);
  try {
    const captured = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: Boolean(clip),
      ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    });
    return Buffer.from(captured.data, "base64");
  } finally { await cdp.detach().catch(() => {}); }
}

export function isElementFullyInViewport(
  bounds: { x: number; y: number; width: number; height: number } | null,
  viewport: { width: number; height: number } | null,
): boolean {
  return Boolean(bounds && viewport &&
    [bounds.x, bounds.y, bounds.width, bounds.height, viewport.width, viewport.height].every(Number.isFinite) &&
    bounds.width > 0 && bounds.height > 0 &&
    bounds.x >= 0 && bounds.y >= 0 &&
    bounds.x + bounds.width <= viewport.width &&
    bounds.y + bounds.height <= viewport.height);
}

type ElementBounds = { x: number; y: number; width: number; height: number };

// A locator bounding box is relative to the viewport but does not include
// clipping imposed by overflow ancestors. Keep this check in the page so an
// unobscured document-space target is not mistaken for a clipped capture
// region; CDP can still capture a valid target beyond the viewport.
export async function elementCaptureViewportState(
  region: Locator,
): Promise<{ bounds: ElementBounds | null; needsScroll: boolean; clippedByAncestor: boolean; exceedsViewport: boolean }> {
  return await region.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    const finite = [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite);
    if (
      !finite ||
      bounds.width <= 0 ||
      bounds.height <= 0
    )
      return { bounds: finite ? bounds : null, needsScroll: true, clippedByAncestor: true, exceedsViewport: false };

    // The client box is the area that descendants may paint into.  Check only
    // axes that the ancestor actually clips; overflow:hidden remains eligible
    // for native programmatic scrolling, while overflow:clip is revalidated
    // after that attempt and deterministically rejected if it cannot reveal
    // the entire target.
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = window.getComputedStyle(ancestor);
      const clipsX = /^(?:auto|scroll|hidden|clip|overlay)$/.test(style.overflowX);
      const clipsY = /^(?:auto|scroll|hidden|clip|overlay)$/.test(style.overflowY);
      if (!clipsX && !clipsY) continue;
      const container = ancestor.getBoundingClientRect();
      const left = container.left + ancestor.clientLeft;
      const top = container.top + ancestor.clientTop;
      const right = left + ancestor.clientWidth;
      const bottom = top + ancestor.clientHeight;
      if (
        (clipsX && (rect.left < left || rect.right > right)) ||
        (clipsY && (rect.top < top || rect.bottom > bottom))
      )
        return { bounds, needsScroll: true, clippedByAncestor: true, exceedsViewport: false };
    }
    // CDP captures a document-space clip with captureBeyondViewport enabled.
    // A target larger than the viewport is therefore valid when no overflow
    // ancestor clips it. Keep scrolling for smaller offscreen elements (which
    // may trigger lazy content), but do not require an impossible full fit.
    const fitsViewport = bounds.width <= window.innerWidth && bounds.height <= window.innerHeight;
    const withinViewport =
      bounds.x >= 0 && bounds.y >= 0 &&
      bounds.x + bounds.width <= window.innerWidth &&
      bounds.y + bounds.height <= window.innerHeight;
    return {
      bounds,
      needsScroll: fitsViewport && !withinViewport,
      clippedByAncestor: false,
      exceedsViewport: !fitsViewport,
    };
  });
}

export async function navigateForCapture(page: Page, url: string, deadline: number, allowHttpErrorPage = false) {
  // Inspect the final HTTP redirect response as soon as it commits. An error
  // document must not spend the capture budget loading scripts before rejection.
  // Successful documents still require DOMContentLoaded: commit alone is not
  // evidence that parsing, deferred scripts or application initialization finished.
  const response = await page.goto(url, {
    waitUntil: "commit",
    timeout: Math.max(1, deadline - Date.now()),
  });
  if (!response) throw Error("Capture navigation failed");
  if (!response.ok() && !allowHttpErrorPage)
    throw (detectAttention(response.status(), new URL(page.url()).pathname, "", false, false) ??
      new HttpError(422, "Website returned an unsuccessful HTTP response"));
  await page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) });
  return response.status();
}

export async function scrollCaptureRegion(region: Locator) {
  // Visibility and uniqueness are checked by the caller. Native instant scroll
  // handles nested scroll containers without Playwright's redundant pre-scroll
  // stability wait. The capture still requires stable bounds AFTER scrolling.
  await region.evaluate((element) => element.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }));
}

const boxIsClose = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;

export async function stableElementBounds(
  sample: () => Promise<{ x: number; y: number; width: number; height: number } | null>,
  nextFrame: () => Promise<void>,
  deadline: number,
  initial?: { x: number; y: number; width: number; height: number } | null,
) {
  let previous = initial === undefined ? await sample() : initial, bounds = previous;
  for (let attempt = 0; attempt < 4 && Date.now() < deadline; attempt++) {
    await nextFrame();
    const current = await sample();
    if (previous && current && boxIsClose(previous, current)) return current;
    previous = current;
    bounds = current;
  }
  return bounds ? null : undefined;
}

// This runs only as part of our fixed capture implementation; monitors cannot
// provide arbitrary JavaScript. It preserves DOM order without mutating the
// document that will also be used by visual capture.
async function visibleText(locator: Locator, ignoreSelectors: string[]) {
  // Fixed page code only: monitors cannot provide arbitrary JavaScript. Traverse
  // text nodes without mutating the page that the visual capture reuses.
  return await locator.evaluateAll((selected, ignored) => {
    const roots: Element[] = [];
    root: for (const node of selected) {
      for (const parent of selected)
        if (parent !== node && parent.contains(node)) continue root;
      roots.push(node);
    }
    const excludedTags = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"]);
    const chunks: string[] = [];
    for (const root of roots) {
      // Check each element once and prune hidden subtrees. The previous
      // text-node/ancestor walk called getComputedStyle repeatedly for large
      // application pages, which could consume the whole capture budget.
      const pending: Node[] = [root];
      while (pending.length) {
        const node = pending.pop()!;
        if (node.nodeType === Node.TEXT_NODE) {
          chunks.push(node.nodeValue ?? "");
          continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const element = node as Element;
        if (
          excludedTags.has(element.tagName) ||
          element.hasAttribute("hidden") ||
          ignored.some((selector) => element.matches(selector))
        )
          continue;
        const style = window.getComputedStyle(element);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.contentVisibility === "hidden" ||
          style.opacity === "0"
        )
          continue;
        for (let index = element.childNodes.length - 1; index >= 0; index--)
          pending.push(element.childNodes[index]);
      }
    }
    return chunks.join("\n");
  }, ignoreSelectors);
}
export function validateJinaReaderContent(body: Buffer) {
  const text = jinaReaderText(body.toString("utf8"));
  const compact = text.replace(/\s+/g, " ").toLowerCase();
  const challenge = /(?:just a moment\.{0,3}|performing security verification|verify you are human|complete (?:the )?captcha|cloudflare challenge|bot verification)/.test(compact);
  const accessFailure = /(?:access denied|forbidden|request failed|error 10\d{2})/.test(compact);
  const errorDocument = /^(?:error|forbidden|access denied|request failed)\b/.test(compact) || /<(?:html|title)[^>]*>.*(?:captcha|cloudflare|access denied|forbidden)/i.test(text);
  // A normal article can mention CAPTCHA or Cloudflare. Only block compact
  // interstitial/error documents with an independent failure signal.
  if (!text || (text.length < 600 && (accessFailure || challenge)) || (challenge && accessFailure)) throw new HttpError(422, "Reader content could not be verified. Keep the existing baseline and retry.");
  return text;
}
export async function capture(
  m: Monitor,
  cfg: Config,
  policy = new EgressPolicy(),
  signal?: AbortSignal,
  previewText = false,
): Promise<Capture> {
  if (signal?.aborted) throw (signal.reason ?? new ChromiumCoordinationLost());
  const captureTimeoutMs = effectiveCaptureTimeout(m, cfg);
  const deadline = Date.now() + captureTimeoutMs;
  let stage: CaptureStage = "target_validation";
  const timings: CaptureTimings = {};
  let stageStarted = performance.now();
  const enterStage = (next: CaptureStage) => {
    if (next !== "cleanup" && signal?.aborted) throw signal.reason;
    timings[stage] = Math.round((timings[stage] ?? 0) + performance.now() - stageStarted);
    stage = next;
    stageStarted = performance.now();
  };
  const finishTimings = () => {
    const now = performance.now();
    timings[stage] = Math.round((timings[stage] ?? 0) + now - stageStarted);
    // catch/return records the active stage before finally enters cleanup.
    // Advance the checkpoint so that transition cannot count this work twice.
    stageStarted = now;
  };
  let proxy: Awaited<ReturnType<typeof browserProxy>> | undefined;
  let browser: Browser | undefined;
  let timer: NodeJS.Timeout | undefined;
  let deadlineElapsed = false;
  try {
    await policy.target(m.url);
    if (m.kind === "file") {
      enterStage("navigation");
      const found = await fetchFileMetadata(m.url, policy, parseFileMetadata(m.file_baseline), captureTimeoutMs);
      finishTimings();
      return { text: serializeFileMetadata(found), screenshot: null, http_status: found.status, timings };
    }
    if (m.kind !== "browser") {
      enterStage("navigation");
      const response = m.text_source === "jina"
        ? await fetchJinaReader(m, policy, captureTimeoutMs)
        : await safeFetch(m.url, policy, captureTimeoutMs);
      const text =
        m.kind === "api"
          ? JSON.stringify(
              m.json_paths?.length
                ? selectJsonFields(JSON.parse(response.body.toString()), m.json_paths, m.json_array_order)
                : stableJSON(JSON.parse(response.body.toString())), null, 2)
          : response.body.toString();
      finishTimings();
      return { text: normalizeText(text, m), screenshot: null, timings };
    }
    const privateValues = m.private_values ?? {};
    const privateWorkflow = (m.browser_steps ?? []).some(
      (s) => s.action === "fill_private",
    );
    if (
      privateWorkflow &&
      (m.visual_enabled || new URL(m.url).protocol !== "https:")
    )
      throw new HttpError(
        422,
        "Private workflows require HTTPS and text-only capture",
      );
    if ((m.text_source === "jina" || m.text_source === "markdown_new") && m.text_enabled && !m.visual_enabled) {
      enterStage("navigation");
      const readerText = m.text_source === "jina" ? validateJinaReaderContent((await fetchJinaReader(m, policy, captureTimeoutMs)).body) : await fetchMarkdownNew(m, policy, captureTimeoutMs);
      enterStage("text_extraction");
      const text = m.extraction_mode === "selected_text"
          ? normalizeText(applySelectedTextRule(m.extraction_rule?.version === 3 ? readerText : readableJinaLines(readerText).join("\n"), m.extraction_rule!), { ...m, ignore_text: [], ignore_case: false, normalize_whitespace: true })
          : normalizeText(readerText, m);
      finishTimings();
      return { text, screenshot: null, timings };
    }
    enterStage("proxy_initialization");
    proxy = await browserProxy(policy);
    enterStage("browser_launch");
    const { chromium } = await import("playwright");
    browser = await chromium.launch({
      headless: true,
      timeout: Math.max(1, deadline - Date.now()),
      chromiumSandbox: true,
      executablePath: cfg.PLAYWRIGHT_EXECUTABLE_PATH,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
    });
    enterStage("browser_context");
    const viewport = browserViewport(Boolean(m.mobile_view));
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      javaScriptEnabled: !m.disable_javascript,
      isMobile: Boolean(m.mobile_view),
      hasTouch: Boolean(m.mobile_view),
      userAgent: m.mobile_view ? "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" : undefined,
      locale: "en-US",
      timezoneId: "UTC",
      reducedMotion: "reduce",
      colorScheme: "light",
      serviceWorkers: "block",
      acceptDownloads: false,
      ignoreHTTPSErrors: false,
    });
    const stopForLeaseLoss = () => { void context.close().catch(() => {}); };
    signal?.addEventListener("abort", stopForLeaseLoss, { once: true });
    if (signal?.aborted) stopForLeaseLoss();
    context.once("close", () => signal?.removeEventListener("abort", stopForLeaseLoss));
    timer = setTimeout(() => {
      deadlineElapsed = true;
      void context.close().catch(() => {});
    }, Math.max(1, deadline - Date.now()));
    context.setDefaultTimeout(Math.min(captureTimeoutMs, 10000));
    // The pinned-IP proxy validates every redirect and subresource at socket
    // connection time. Keep only the stricter same-origin rule needed by
    // private workflows; duplicating DNS validation for every normal request
    // adds avoidable navigation latency without strengthening egress safety.
    await installBrowserRouting(context, m.url, {
      privateWorkflow,
      blockTrackers: Boolean(m.block_ads_trackers),
    });
    enterStage("navigation");
    const page = await context.newPage();
    const statusObserver = observeMainFrameStatus(page);
    const initialStatus = await navigateForCapture(page, m.url, deadline, Boolean(m.monitor_http_error_pages));
    statusObserver.setInitial(initialStatus);
    enterStage("browser_steps");
    const skipStepsForErrorPage = Boolean(m.monitor_http_error_pages && initialStatus >= 400);
    let stepWarning;
    let stepsSkippedForErrorPage = skipStepsForErrorPage;
    if (!skipStepsForErrorPage) {
      try {
        stepWarning = await runSteps(
          page,
          m.browser_steps ?? [],
          Math.min(deadline, Date.now() + (m.step_budget_ms ?? 20000)),
          privateValues,
          deadline,
        );
      } catch (error) {
        if (!(error instanceof StepFailure && m.monitor_http_error_pages && (statusObserver.value() ?? initialStatus) >= 400))
          throw error;
        stepsSkippedForErrorPage = true;
      }
    }
    const warning = stepsSkippedForErrorPage && (m.browser_steps?.length ?? 0) > 0
      ? "browser_steps_skipped_http_error"
      : warningCode(stepWarning);
    const navigationStatus = statusObserver.value() ?? initialStatus;
    enterStage("attention_detection");
    // One bounded DOM round-trip instead of three independent title/locator calls.
    const attentionSignals = await page.evaluate(() => ({
      title: document.title,
      password: Boolean(document.querySelector('input[type="password"]')),
      challenge: Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .cf-challenge, #challenge-running, [data-sitekey]')),
    }));
    const attention = detectAttention(
      navigationStatus,
      new URL(page.url()).pathname,
      attentionSignals.title,
      attentionSignals.password,
      attentionSignals.challenge,
    );
    if (attention instanceof AttentionFailure) throw attention;
    if (attention && !m.monitor_http_error_pages) throw attention;
    if (navigationStatus >= 400 && !m.monitor_http_error_pages)
      throw new HttpError(422, "Website returned an unsuccessful HTTP response");
    if (m.cookie_banner_handling)
      await dismissCookieConsent(page, deadline, m.browser_steps);
    if (m.wait_before_capture_ms) await page.waitForTimeout(Math.min(m.wait_before_capture_ms, Math.max(1, deadline - Date.now())));
    // Font readiness can wait for third-party font downloads until the global
    // capture deadline. Text-only monitors compare DOM text, so font rasterization
    // cannot affect their result; visual captures keep the existing wait.
    if (m.visual_enabled) {
      enterStage("font_wait");
      // Third-party web fonts are optional rendering preparation. A stalled
      // font must not consume the shared capture deadline.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(1500, Math.max(1, deadline - Date.now())));
        void page.evaluate(() => document.fonts.ready).then(
          () => { clearTimeout(timer); resolve(); },
          () => { clearTimeout(timer); resolve(); },
        );
      });
    }
    enterStage("text_extraction");
    const errorPageFallback = Boolean(m.monitor_http_error_pages && navigationStatus >= 400);
    const locator = !errorPageFallback && m.selector
      ? m.selector_type === "xpath"
        ? page.locator("xpath=" + m.selector)
        : locate(page, m.selector)
      : page.locator("body");
    let extracted = m.text_enabled
      ? await visibleText(locator, m.ignore_selectors)
      : "";
    for (const value of Object.values(privateValues))
      extracted = extracted.split(value).join("[private]");
    const text = m.text_enabled && previewText ? extracted : m.text_enabled ? (m.extraction_mode === "selected_text"
      ? normalizeText(applySelectedTextRule(m.extraction_rule?.version === 3 ? extracted : readableJinaLines(extracted).join("\n"), m.extraction_rule!), { ...m, ignore_text: [], ignore_case: false, normalize_whitespace: true })
      : normalizeText(extracted, m)) : null;
    if (m.text_enabled && !errorPageFallback && m.selector && (await locator.count()) === 0)
      throw new HttpError(422, "Extraction selector matched no elements");
    // Freeze animations and use the same page for DOM and all screenshot modes.
    let screenshot: Buffer | null = null;
    if (m.visual_enabled) {
      enterStage("screenshot");
      await installCaptureStabilityStyle(context, page, Boolean(m.disable_javascript));
      const limits = {
        width: cfg.MAX_CAPTURE_WIDTH,
        height: cfg.MAX_CAPTURE_HEIGHT,
        pixels: cfg.MAX_CAPTURE_PIXELS,
      };
      const options = {
        type: "png" as const,
        animations: "disabled" as const,
        timeout: Math.max(1, deadline - Date.now()),
        mask: m.mask_selectors.map((s) =>
          s.startsWith("xpath=") ? page.locator(s) : locate(page, s),
        ),
      };
      const captureMode = errorPageFallback ? "viewport" : m.capture_mode;
      if (captureMode === "element") {
        enterStage("selector_lookup");
        const region = locate(
          page,
          m.capture_selector,
          m.capture_selector_type,
        );
        const count = await region.count();
        if (count === 0) throw new CaptureFailure("selector_lookup", "selector_missing", "Capture selector matched no element.");
        if (count !== 1) throw new CaptureFailure("selector_lookup", "selector_ambiguous", "Capture selector must match exactly one element.");
        enterStage("visibility_validation");
        if (!(await region.isVisible()))
          throw new CaptureFailure("visibility_validation", "element_not_visible", "Capture region is not visible.");
        enterStage("scroll_into_view");
        // Playwright scroll actionability can be slow even when the element is
        // fully on screen. Preserve the existing scroll for offscreen/lazy
        // content, but avoid it when the current bounds are already visible.
        const initial = await elementCaptureViewportState(region);
        if (initial.needsScroll) await scrollCaptureRegion(region);
        // scrollIntoView() may not be able to reveal a target inside
        // overflow:clip.  Do not rasterize the clipping background as if it
        // were a complete element screenshot.
        const afterScroll = initial.needsScroll ? await elementCaptureViewportState(region) : initial;
        if (afterScroll.clippedByAncestor)
          throw new CaptureFailure("visibility_validation", "element_not_visible", "Capture region is clipped and cannot be fully revealed.");
        // locator.screenshot performs another potentially long actionability
        // wait. Resolve a stable, validated box and use the bounded page
        // screenshot path shared by the other capture modes instead.
        enterStage("element_stability");
        // Sequential samples avoid the overlapping measurements that rejected
        // harmless single-frame layout movement. The window remains strictly
        // bounded and still requires two consecutive equivalent boxes.
        const bounds = await stableElementBounds(
          () => region.boundingBox(),
          () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))),
          deadline,
          afterScroll.bounds,
        );
        if (bounds === undefined) throw new CaptureFailure("element_stability", "element_not_visible", "Capture region is not visible.");
        if (bounds === null) throw new CaptureFailure("element_stability", "element_unstable", "Capture region did not become stable in the bounded sampling window.");
        checkDimensions(
          { width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) },
          limits,
        );
        enterStage("screenshot_rasterization");
        // Chromium's direct CDP clipping is the lower-overhead path for normal
        // element captures. Its direct clip and page.screenshot({ clip }) path
        // truncate beyond the active viewport. Playwright's element screenshot
        // path explicitly opts into captureBeyondViewport for an oversized
        // target, so use it only after our own visibility/stability checks and
        // only for that valid, already dimension-checked case.
        if (afterScroll.exceedsViewport) screenshot = await region.screenshot(options);
        else if (m.mask_selectors.length) screenshot = await page.screenshot({ ...options, clip: bounds });
        else {
          const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
          screenshot = await cdpScreenshot(context, page, { x: bounds.x + scroll.x, y: bounds.y + scroll.y, width: bounds.width, height: bounds.height });
        }
      } else {
        const size =
          captureMode === "full_page"
            ? await page.evaluate(() => ({
                width: Math.max(
                  document.documentElement.scrollWidth,
                  document.body.scrollWidth,
                  window.innerWidth,
                ),
                height: Math.max(
                  document.documentElement.scrollHeight,
                  document.body.scrollHeight,
                  window.innerHeight,
                ),
              }))
            : viewport;
        checkDimensions(size, limits);
        enterStage("screenshot_rasterization");
        const selectedArea = captureMode === "selected_area" ? captureAreaSchema.parse(m.capture_area) : undefined;
        // Chromium can rasterize an unmasked viewport rectangle directly. The
        // existing PNG crop remains the correctness fallback for masks.
        if (selectedArea && !m.mask_selectors.length) {
          const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
          checkDimensions({ width: selectedArea.width, height: selectedArea.height }, limits);
          screenshot = await cdpScreenshot(context, page, { x: selectedArea.x + scroll.x, y: selectedArea.y + scroll.y, width: selectedArea.width, height: selectedArea.height });
        } else screenshot = (captureMode === "viewport" || captureMode === "selected_area") && !m.mask_selectors.length
          ? await cdpScreenshot(context, page)
          : await page.screenshot({ ...options, fullPage: captureMode === "full_page" });
        if (captureMode === "selected_area") {
          enterStage("image_validation");
          if (m.mask_selectors.length) screenshot = await cropCaptureArea(screenshot, selectedArea!, limits);
        }
      }
      enterStage("image_validation");
      pngDimensions(screenshot, limits);
    }
    if (text && text.length > 2_000_000)
      throw Error("Extracted text too large");
    finishTimings();
    return { text, screenshot, http_status: navigationStatus, warning, timings };
  } catch (error) {
    finishTimings();
    if (error instanceof WorkerFatalError) { error.timings = timings; throw error; }
    if (signal?.aborted) throw signal.reason;
    if (error instanceof AttentionFailure) { error.timings = timings; throw error; }
    const failure = error instanceof StepFailure ? captureFailure(error, stage) : deadlineElapsed
      ? new CaptureFailure(stage, (stage as string) === "screenshot_rasterization" ? "screenshot_timeout" : "timeout",
          (stage as string) === "element_stability" ? "Capture deadline expired while confirming region stability. Check for continuous layout movement or stalled rendering." : undefined)
      : captureFailure(error, stage);
    failure.timings = timings;
    throw failure;
  } finally {
    if (timer) clearTimeout(timer);
    enterStage("cleanup");
    const browserToClose = browser;
    const proxyToClose = proxy;
    const browserClosed = await closeWithDeadline(browserToClose ? () => browserToClose.close() : undefined);
    const proxyClosed = await closeWithDeadline(proxyToClose ? () => proxyToClose.close() : undefined);
    finishTimings();
    if (!browserClosed) throw new WorkerFatalError("browser", timings);
    if (!proxyClosed) throw new WorkerFatalError("proxy", timings);
  }
}
