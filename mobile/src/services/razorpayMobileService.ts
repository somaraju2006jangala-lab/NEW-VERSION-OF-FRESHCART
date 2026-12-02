import { Platform } from 'react-native';
import {
  RazorpayOrderResponse,
  PaymentVerificationRequest,
  VerifiedPaymentResult,
  CreateOrderParams,
} from '../types/payment';
import { DEFAULT_LAN_IP, getApiBaseUrl } from '../config/api';

const PROD_RAZORPAY_BACKEND_URL = 'https://razorpaysample.onrender.com/api';

// For local testing if running razorpay backend on port 5001
const getLocalRazorpayUrl = (): string => {
  if (Platform.OS === 'android') {
    return `http://${DEFAULT_LAN_IP || '10.240.114.237'}:5001/api`;
  }
  return `http://${DEFAULT_LAN_IP || '10.240.114.237'}:5001/api`;
};

export function getRazorpayBackendUrl(): string {
  if (process.env.EXPO_PUBLIC_RAZORPAY_URL) {
    return process.env.EXPO_PUBLIC_RAZORPAY_URL.replace(/\/$/, '');
  }
  // If explicitly configured for local development
  if (process.env.EXPO_PUBLIC_USE_LOCAL_PAYMENT === 'true') {
    return getLocalRazorpayUrl();
  }
  // Default to reliable Render Razorpay backend service
  return PROD_RAZORPAY_BACKEND_URL;
}

export interface RazorpayMobilePerfDiagnostics {
  healthCheckMs: number;
  healthCacheHit: boolean;
  inFlightReused: boolean;
  readinessRetries: number;
  readinessRetryWaitMs: number;
  createOrderMs: number;
  serverDbLookupMs?: number;
  serverGatewayMs?: number;
}

export class RazorpayMobileService {
  private static lastWarmUpTimestamp = 0;
  private static warmUpInFlight: Promise<boolean> | null = null;
  private static readinessInFlight: Promise<boolean> | null = null;
  private static cachedHealth: { healthy: boolean; timestamp: number } | null = null;
  private static WARM_UP_CACHE_TTL_MS = 90000; // 90 seconds cooldown
  private static READINESS_CACHE_TTL_MS = 90000; // Aligned 90s readiness reuse window
  private static orderInFlight: Map<string, Promise<RazorpayOrderResponse>> = new Map();
  private static lastDiagnostics: RazorpayMobilePerfDiagnostics = {
    healthCheckMs: 0,
    healthCacheHit: false,
    inFlightReused: false,
    readinessRetries: 0,
    readinessRetryWaitMs: 0,
    createOrderMs: 0,
  };

  static getLastDiagnostics(): RazorpayMobilePerfDiagnostics {
    return { ...this.lastDiagnostics };
  }

  private static isRecentHealthValid(now = Date.now()): boolean {
    if (this.cachedHealth?.healthy && now - this.cachedHealth.timestamp < this.READINESS_CACHE_TTL_MS) {
      return true;
    }
    return this.lastWarmUpTimestamp > 0 && now - this.lastWarmUpTimestamp < this.WARM_UP_CACHE_TTL_MS;
  }

  private static async parseHealthyResponse(res: Response | null): Promise<boolean> {
    if (!res || !res.ok) return false;
    const data: any = await res.json().catch(() => null);
    if (!data) return false;
    const directStatus = String(data?.status || '').toLowerCase();
    const proxiedStatus = String(data?.backend?.status || '').toLowerCase();
    return (
      data?.ready === true ||
      directStatus === 'healthy' ||
      directStatus === 'ok' ||
      proxiedStatus === 'healthy' ||
      proxiedStatus === 'ok'
    );
  }

  /**
   * Helper fetch with timeout and retry for Render cold start tolerance (up to 90s).
   */
  private static async fetchWithTimeout(
    url: string,
    options: RequestInit = {},
    timeoutMs = 90000,
    retries = 1,
    retryDelayMs = 2500
  ): Promise<Response> {
    let lastError: any = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(url, {
          ...options,
          signal: controller.signal,
        });

        // 502/503/504 indicates Render backend container is waking up from sleep
        if (
          (response.status === 502 || response.status === 503 || response.status === 504) &&
          attempt < retries
        ) {
          console.warn(`[RazorpayMobile] Backend waking up (HTTP ${response.status}). Retrying...`);
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }

        return response;
      } catch (err: any) {
        lastError = err;
        const isAbort = err.name === 'AbortError';
        if (attempt < retries && isAbort) {
          console.warn(`[RazorpayMobile] Request timed out. Retrying in ${retryDelayMs}ms...`);
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    }

    throw lastError || new Error('Request failed after retries.');
  }

  private static async probeSingleHealth(timeoutMs = 12000): Promise<{ healthy: boolean; reason: string }> {
    const primaryUrl = getRazorpayBackendUrl();
    try {
      const res = await this.fetchWithTimeout(`${primaryUrl}/health`, { method: 'GET' }, timeoutMs, 0, 0);
      if (await this.parseHealthyResponse(res)) {
        return { healthy: true, reason: 'ok' };
      }
      if (primaryUrl !== PROD_RAZORPAY_BACKEND_URL) {
        const prodRes = await this.fetchWithTimeout(`${PROD_RAZORPAY_BACKEND_URL}/health`, { method: 'GET' }, timeoutMs, 0, 0).catch(() => null);
        if (await this.parseHealthyResponse(prodRes)) {
          return { healthy: true, reason: 'ok' };
        }
      }
    } catch {
      // Fallback to FreshCart backend /api/payment/health proxy
    }

    try {
      const apiBase = await getApiBaseUrl();
      const proxyRes = await this.fetchWithTimeout(
        `${apiBase}/api/payment/health?timeoutMs=${Math.min(Math.max(timeoutMs, 2000), 30000)}`,
        { method: 'GET' },
        timeoutMs + 2000,
        0,
        0
      );
      if (await this.parseHealthyResponse(proxyRes)) {
        return { healthy: true, reason: 'ok' };
      }
      return { healthy: false, reason: `HTTP ${proxyRes.status} (starting)` };
    } catch (err: any) {
      return { healthy: false, reason: err?.message || 'Service starting' };
    }
  }

  /**
   * Lightweight health-check / warm-up probe triggered when customer clicks the Cart icon.
   * Completely asynchronous, non-blocking, and deduplicated (skips redundant requests within 90s).
   * Tolerates sleeping Render backend cold start.
   */
  static async warmUpBackend(): Promise<boolean> {
    const now = Date.now();

    // 1. Cooldown deduplication: skip redundant requests if user opens/closes cart multiple times within 90s
    if (now - this.lastWarmUpTimestamp < this.WARM_UP_CACHE_TTL_MS) {
      console.log('[RazorpayMobileWarmUp] Backend recently warmed up. Skipping redundant ping.');
      return true;
    }

    // 2. In-flight deduplication: reuse active probe
    if (this.warmUpInFlight) {
      console.log('[RazorpayMobileWarmUp] Reusing active in-flight warm-up probe...');
      return this.warmUpInFlight;
    }

    this.warmUpInFlight = (async () => {
      try {
        console.log('[RazorpayMobileWarmUp] Cart icon clicked: Sending lightweight warm-up ping to Razorpay backend...');
        let res: Response | null = null;
        const primaryUrl = getRazorpayBackendUrl();

        // 1. Ping Render / configured Razorpay backend /health directly to wake sleeping dyno
        try {
          res = await this.fetchWithTimeout(`${primaryUrl}/health`, { method: 'GET' }, 25000, 2, 2500);
        } catch (fetchErr: any) {
          if (primaryUrl !== PROD_RAZORPAY_BACKEND_URL) {
            console.log('[RazorpayMobileWarmUp] Configured backend unavailable. Falling back to Render production backend...');
            res = await this.fetchWithTimeout(`${PROD_RAZORPAY_BACKEND_URL}/health`, { method: 'GET' }, 25000, 2, 2500).catch(() => null);
          } else {
            console.warn('[RazorpayMobileWarmUp] Direct /health ping notice:', fetchErr?.message || fetchErr);
          }
        }

        // 2. Fallback to FreshCart backend /api/payment/health proxy if direct probe did not confirm healthy
        let isHealthy = await this.parseHealthyResponse(res);

        // 2. Fallback to FreshCart backend /api/payment/health proxy if direct probe did not confirm healthy
        if (!isHealthy) {
          try {
            const apiBase = await getApiBaseUrl();
            const proxyRes = await this.fetchWithTimeout(`${apiBase}/api/payment/health?timeoutMs=15000`, { method: 'GET' }, 18000, 1, 2000);
            isHealthy = await this.parseHealthyResponse(proxyRes);
          } catch {
            isHealthy = false;
          }
        }

        if (isHealthy) {
          console.log('[RazorpayMobileWarmUp] Razorpay backend is warm and ready.');
          const ts = Date.now();
          this.lastWarmUpTimestamp = ts;
          this.cachedHealth = { healthy: true, timestamp: ts };
          return true;
        }
        return false;
      } catch (err: any) {
        console.warn('[RazorpayMobileWarmUp] Background warm-up notice (non-blocking):', err?.message || err);
        return false;
      } finally {
        this.warmUpInFlight = null;
      }
    })();

    return this.warmUpInFlight;
  }

  /**
   * Checks Razorpay backend readiness on checkout / Razorpay selection,
   * reusing recent healthy checks (90s) and active warm-up probes cleanly.
   */
  static async ensureBackendReady(options?: {
    maxWaitMs?: number;
    probeTimeoutMs?: number;
    background?: boolean;
    onRetry?: (attempt: number, reason: string) => void;
  }): Promise<boolean> {
    const tStart = performance.now();
    if (this.isRecentHealthValid()) {
      this.lastDiagnostics.healthCheckMs = 0;
      this.lastDiagnostics.healthCacheHit = true;
      this.lastDiagnostics.readinessRetries = 0;
      return true;
    }

    if (this.readinessInFlight) {
      this.lastDiagnostics.inFlightReused = true;
      return this.readinessInFlight;
    }

    const maxWaitMs = options?.maxWaitMs ?? (options?.background ? 45000 : 12000);
    const probeTimeoutMs = options?.probeTimeoutMs ?? 10000;

    this.readinessInFlight = (async () => {
      let retriesUsed = 0;
      let retryWaitStartedAt = 0;
      try {
        if (this.warmUpInFlight) {
          this.lastDiagnostics.inFlightReused = true;
          const warmed = await this.warmUpInFlight.catch(() => false);
          if (warmed) {
            this.lastDiagnostics.healthCheckMs = Math.round(performance.now() - tStart);
            this.lastDiagnostics.healthCacheHit = false;
            return true;
          }
        }

        const deadline = Date.now() + maxWaitMs;
        let attempt = 0;

        while (true) {
          attempt += 1;
          const remaining = deadline - Date.now();
          if (remaining <= 0) return false;

          const probeResult = await this.probeSingleHealth(Math.min(probeTimeoutMs, Math.max(remaining, 3000)));
          if (probeResult.healthy) {
            const ts = Date.now();
            this.lastWarmUpTimestamp = ts;
            this.cachedHealth = { healthy: true, timestamp: ts };
            this.lastDiagnostics.healthCheckMs = Math.round(performance.now() - tStart);
            this.lastDiagnostics.healthCacheHit = false;
            this.lastDiagnostics.readinessRetries = retriesUsed;
            this.lastDiagnostics.readinessRetryWaitMs = retryWaitStartedAt
              ? Math.round(performance.now() - retryWaitStartedAt)
              : 0;
            return true;
          }

          if (Date.now() + 2000 >= deadline) {
            this.lastDiagnostics.readinessRetries = retriesUsed;
            return false;
          }

          retriesUsed += 1;
          if (!retryWaitStartedAt) retryWaitStartedAt = performance.now();
          options?.onRetry?.(attempt, probeResult.reason);
          console.warn(`[RazorpayMobileReady] Backend starting (${probeResult.reason}). Retrying health check (attempt ${attempt})...`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      } finally {
        this.readinessInFlight = null;
      }
    })();

    return this.readinessInFlight;
  }

  /**
   * Non-blocking pre-pay preparation: reuses recent health check (0ms) or briefly joins an
   * active warm-up/readiness probe (<=1500ms cap) without delaying order creation for 65s.
   */
  static async prepareForFastCheckout(maxInFlightWaitMs = 1500): Promise<void> {
    const t0 = performance.now();
    this.lastDiagnostics.inFlightReused = false;
    this.lastDiagnostics.readinessRetries = 0;
    this.lastDiagnostics.readinessRetryWaitMs = 0;

    if (this.isRecentHealthValid()) {
      this.lastDiagnostics.healthCheckMs = 0;
      this.lastDiagnostics.healthCacheHit = true;
      return;
    }

    this.lastDiagnostics.healthCacheHit = false;
    const activeProbe = this.warmUpInFlight || this.readinessInFlight;
    if (activeProbe) {
      this.lastDiagnostics.inFlightReused = true;
      await Promise.race([
        activeProbe.catch(() => false),
        new Promise<void>((resolve) => setTimeout(resolve, maxInFlightWaitMs)),
      ]);
      this.lastDiagnostics.healthCheckMs = Math.round(performance.now() - t0);
      return;
    }

    this.lastDiagnostics.healthCheckMs = 0;
  }

  /**
   * Creates a Razorpay order through the authoritative backend.
   */
  static async createPaymentOrder(params: CreateOrderParams): Promise<RazorpayOrderResponse> {
    const orderKey = params.freshcart_order_id;
    const existing = this.orderInFlight.get(orderKey);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const createStartedAt = performance.now();
      try {
        console.log(`[RazorpayMobile] Requesting order creation for ${params.freshcart_order_id}...`);

        // 1. Authoritatively create order via FreshCart backend (/api/payment/create-order)
        // so server calculates exact product prices, pack sizes, coupons, and delivery charges
        try {
          const apiBase = await getApiBaseUrl();
          const createOrderUrl = `${apiBase}/api/payment/create-order`;
          console.log('[RazorpayMobile] POST', createOrderUrl, {
            freshcart_order_id: params.freshcart_order_id,
            items: params.items,
            appliedCoupon: params.appliedCoupon || null,
          });
          const freshcartRes = await this.fetchWithTimeout(
            createOrderUrl,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(params),
            },
            45000,
            1,
            2000
          );

          if (freshcartRes.ok) {
            const fcData = await freshcartRes.json();
            console.log('[RazorpayMobile] Raw create-order response:', {
              razorpay_order_id: fcData?.data?.razorpay_order_id,
              amount: fcData?.data?.amount,
              amount_in_paise: fcData?.data?.amount_in_paise,
              authoritativeTotal: fcData?.data?.authoritativeTotal,
              currency: fcData?.data?.currency,
            });
            if (fcData.success && fcData.data?.razorpay_order_id) {
              this.lastDiagnostics.createOrderMs = Math.round(performance.now() - createStartedAt);
              this.lastDiagnostics.serverDbLookupMs = fcData.timings?.dbLookupMs;
              this.lastDiagnostics.serverGatewayMs = fcData.timings?.razorpayGatewayMs;
              const ts = Date.now();
              this.lastWarmUpTimestamp = ts;
              this.cachedHealth = { healthy: true, timestamp: ts };
              console.log(`[RazorpayMobile] Order created via FreshCart server: ${fcData.data.razorpay_order_id} (${this.lastDiagnostics.createOrderMs}ms)`);
              return fcData.data;
            }
          } else if (freshcartRes.status === 400 || freshcartRes.status === 409) {
            const errJson = await freshcartRes.json().catch(() => null);
            if (errJson?.error) {
              throw new Error(errJson.error);
            }
          }
        } catch (fcErr: any) {
          if (fcErr?.message && (fcErr.message.includes('already been paid') || fcErr.message.includes('conflict'))) {
            throw fcErr;
          }
          console.warn('[RazorpayMobile] FreshCart server create-order fallback:', fcErr?.message || fcErr);
        }

        // 2. Fallback to direct Razorpay backend if FreshCart server proxy fails
        const subtotal = params.items.reduce((sum, it) => sum + it.price * it.quantity, 0);
        const rzpBackendUrl = getRazorpayBackendUrl();

        let res: Response;
        try {
          res = await this.fetchWithTimeout(
            `${rzpBackendUrl}/orders/create`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                freshcart_order_id: params.freshcart_order_id,
                amount: subtotal,
                currency: 'INR',
                customer: params.customer,
                items: params.items,
                notes: {
                  delivery_address: params.deliveryAddress,
                  applied_coupon: params.appliedCoupon || '',
                },
              }),
            },
            90000,
            1,
            2500
          );
        } catch (fetchErr: any) {
          if (rzpBackendUrl !== PROD_RAZORPAY_BACKEND_URL) {
            console.log('[RazorpayMobile] Local backend order create failed. Trying Render production backend...');
            res = await this.fetchWithTimeout(
              `${PROD_RAZORPAY_BACKEND_URL}/orders/create`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  freshcart_order_id: params.freshcart_order_id,
                  amount: subtotal,
                  currency: 'INR',
                  customer: params.customer,
                  items: params.items,
                  notes: {
                    delivery_address: params.deliveryAddress,
                    applied_coupon: params.appliedCoupon || '',
                  },
                }),
              },
              90000,
              1,
              2500
            );
          } else {
            throw fetchErr;
          }
        }

        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data?.error || `Failed to create payment order (HTTP ${res.status}).`);
        }

        this.lastDiagnostics.createOrderMs = Math.round(performance.now() - createStartedAt);
        const ts = Date.now();
        this.lastWarmUpTimestamp = ts;
        this.cachedHealth = { healthy: true, timestamp: ts };
        return data.data;
      } finally {
        this.orderInFlight.delete(orderKey);
      }
    })();

    this.orderInFlight.set(orderKey, promise);
    return promise;
  }

  /**
   * Authoritatively verifies Razorpay HMAC-SHA256 signature with the backend.
   */
  static async verifyPayment(payload: PaymentVerificationRequest): Promise<VerifiedPaymentResult> {
    console.log(`[RazorpayMobile] Verifying cryptographic signature for ${payload.freshcart_order_id}...`);

    // 1. Verify through FreshCart backend (/api/payment/verify) first
    try {
      const apiBase = await getApiBaseUrl();
      const verifyUrl = `${apiBase}/api/payment/verify`;
      console.log('[RazorpayMobile] POST', verifyUrl, {
        freshcart_order_id: payload.freshcart_order_id,
        razorpay_order_id: payload.razorpay_order_id,
        razorpay_payment_id: payload.razorpay_payment_id,
        expectedAmountInPaise: payload.expectedAmountInPaise,
        expectedCurrency: payload.expectedCurrency || 'INR',
      });

      const fcVerifyRes = await this.fetchWithTimeout(
        verifyUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        30000,
        1,
        1500
      );

      const fcData = await fcVerifyRes.json().catch(() => null);
      if (fcVerifyRes.ok && fcData?.success && fcData?.data?.verified) {
        console.log('[RazorpayMobile] FreshCart backend verify result:', {
          verified: fcData.data.verified,
          freshcart_order_id: fcData.data.freshcart_order_id,
          razorpay_order_id: fcData.data.razorpay_order_id,
          razorpay_payment_id: fcData.data.razorpay_payment_id,
          amount: fcData.data.amount,
          amount_in_paise: fcData.data.amount_in_paise,
          currency: fcData.data.currency,
          orderSaved: fcData.data.orderSaved,
        });
        return fcData.data;
      }

      // Never fall back to direct Razorpay backend if FreshCart explicitly rejected
      // (invalid signature, amount mismatch, currency mismatch, or duplicate verification)
      if (fcVerifyRes.status >= 400 && fcVerifyRes.status < 500) {
        const rejectErr: any = new Error(
          fcData?.error || `Payment verification rejected (HTTP ${fcVerifyRes.status}).`
        );
        rejectErr.isAuthoritativeRejection = true;
        rejectErr.status = fcVerifyRes.status;
        throw rejectErr;
      }
    } catch (fcErr: any) {
      if (fcErr?.isAuthoritativeRejection) {
        throw fcErr;
      }
      console.warn('[RazorpayMobile] FreshCart verify fallback:', fcErr?.message || fcErr);
    }

    // 2. Fallback to direct Razorpay backend verification
    const rzpBackendUrl = getRazorpayBackendUrl();

    let res: Response;
    try {
      res = await this.fetchWithTimeout(
        `${rzpBackendUrl}/payments/verify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        30000,
        1,
        1500
      );
    } catch (fetchErr: any) {
      if (rzpBackendUrl !== PROD_RAZORPAY_BACKEND_URL) {
        console.log('[RazorpayMobile] Falling back to Render backend for payment verification...');
        res = await this.fetchWithTimeout(
          `${PROD_RAZORPAY_BACKEND_URL}/payments/verify`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          30000,
          1,
          1500
        );
      } else {
        throw fetchErr;
      }
    }

    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Payment signature verification failed.');
    }

    return data.data;
  }

  /**
   * Reports payment dismissal or failure to backend audit logs.
   */
  static async reportFailure(params: {
    freshcart_order_id: string;
    razorpay_order_id?: string;
    razorpay_payment_id?: string;
    error_code?: string;
    error_description?: string;
  }): Promise<void> {
    try {
      const apiBase = await getApiBaseUrl();
      await fetch(`${apiBase}/api/payment/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      }).catch(() => null);

      const rzpBackendUrl = getRazorpayBackendUrl();
      await fetch(`${rzpBackendUrl}/payments/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      }).catch(() => null);
    } catch (err) {
      console.warn('[RazorpayMobile] Failed to report failure:', err);
    }
  }
}

