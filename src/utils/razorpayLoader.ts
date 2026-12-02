declare global {
  interface Window {
    Razorpay: any;
  }
}

const SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';
const RAZORPAY_ORIGINS = [
  'https://checkout.razorpay.com',
  'https://api.razorpay.com',
  'https://checkout-static-next.razorpay.com',
  'https://cdn.razorpay.com',
];
let sdkPromise: Promise<boolean> | null = null;
let preconnectInjected = false;

/**
 * Adds dns-prefetch and preconnect hints for all Razorpay checkout & payment-method CDN origins.
 */
export function preconnectRazorpayOrigin(): void {
  if (preconnectInjected || typeof document === 'undefined' || !document.head) return;
  preconnectInjected = true;
  try {
    for (const origin of RAZORPAY_ORIGINS) {
      if (!document.querySelector(`link[rel="dns-prefetch"][href="${origin}"]`)) {
        const dns = document.createElement('link');
        dns.rel = 'dns-prefetch';
        dns.href = origin;
        document.head.appendChild(dns);
      }
      if (!document.querySelector(`link[rel="preconnect"][href="${origin}"]`)) {
        const preconnect = document.createElement('link');
        preconnect.rel = 'preconnect';
        preconnect.href = origin;
        preconnect.crossOrigin = 'anonymous';
        document.head.appendChild(preconnect);
      }
    }
  } catch {
    // Non-fatal browser DOM hint
  }
}

/**
 * Safely preloads Razorpay Checkout.js in the background while the customer reviews checkout.
 */
export function preloadRazorpaySdk(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  preconnectRazorpayOrigin();
  loadRazorpaySdk().catch(() => {
    // Silent background preload; pay click will retry cleanly if needed
  });
}

/**
 * Observes Razorpay's Checkout iframe insertion and load event to measure payment-method UI readiness.
 */
export function observeRazorpayCheckoutReady(
  startedAt: number,
  metrics: Record<string, unknown> = {}
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return;
  let finished = false;
  let observer: MutationObserver | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const done = (stage: string) => {
    if (finished) return;
    finished = true;
    observer?.disconnect();
    if (fallbackTimer) clearTimeout(fallbackTimer);
    console.log(`[RazorpayPerf][Web] Payment UI ${stage}:`, {
      ...metrics,
      checkoutIframeReadyMs: Math.round(performance.now() - startedAt),
    });
  };

  const attachIframeListener = (): boolean => {
    const iframe = document.querySelector(
      'iframe[src*="api.razorpay.com"], .razorpay-container iframe'
    ) as HTMLIFrameElement | null;
    if (!iframe) return false;
    iframe.addEventListener('load', () => done('iframe_loaded'), { once: true });
    return true;
  };

  if (!attachIframeListener() && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => {
      attachIframeListener();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  fallbackTimer = setTimeout(() => {
    observer?.disconnect();
  }, 15000);
}

/**
 * Loads or returns the existing Promise for the Razorpay Checkout SDK.
 * Handles preloading, existing scripts, polling, deduplication, and safe retry after failure.
 */
export function loadRazorpaySdk(timeoutMs = 15000): Promise<boolean> {
  // 1. Instant check: already loaded and initialized on window
  if (typeof window !== 'undefined' && typeof window.Razorpay === 'function') {
    return Promise.resolve(true);
  }

  // 2. Reuse active in-flight loading promise
  if (sdkPromise) {
    return sdkPromise;
  }

  // 3. Create loader promise with polling, DOM listener fallback, and clean error handling
  sdkPromise = new Promise<boolean>((resolve, reject) => {
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (pollTimer) clearInterval(pollTimer);
    };

    const handleSuccess = () => {
      cleanup();
      resolve(true);
    };

    const handleFailure = (msg: string) => {
      cleanup();
      sdkPromise = null; // Reset so subsequent attempt can retry cleanly
      const deadScript = document.querySelector(`script[src="${SCRIPT_URL}"]`);
      if (deadScript) {
        deadScript.remove();
      }
      reject(new Error(msg));
    };

    // Fast-path polling: catches scripts that completed loading before or during event listener registration
    pollTimer = setInterval(() => {
      if (typeof window !== 'undefined' && typeof window.Razorpay === 'function') {
        handleSuccess();
      }
    }, 25);

    // Guard timeout
    timeoutTimer = setTimeout(() => {
      handleFailure('Razorpay Checkout SDK failed to load within timeout period. Please check your network connection.');
    }, timeoutMs);

    // Check if script tag is already in DOM
    let script = document.querySelector(`script[src="${SCRIPT_URL}"]`) as HTMLScriptElement | null;

    if (!script) {
      script = document.createElement('script');
      script.src = SCRIPT_URL;
      script.async = true;
      script.crossOrigin = 'anonymous';
      document.head.appendChild(script);
    }

    script.addEventListener(
      'load',
      () => {
        if (typeof window.Razorpay === 'function') {
          handleSuccess();
        } else {
          setTimeout(() => {
            if (typeof window.Razorpay === 'function') {
              handleSuccess();
            } else {
              handleFailure('Razorpay SDK loaded, but window.Razorpay was not found.');
            }
          }, 50);
        }
      },
      { once: true }
    );

    script.addEventListener(
      'error',
      () => {
        handleFailure('Failed to load Razorpay Checkout SDK from CDN. Please check your internet connection.');
      },
      { once: true }
    );
  });

  return sdkPromise;
}

