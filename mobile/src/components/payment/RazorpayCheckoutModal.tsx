import React, { useMemo, useRef, useCallback, useEffect } from 'react';
import {
  Modal,
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Alert,
  Linking,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import { X, ShieldCheck, Lock } from 'lucide-react-native';
import {
  RazorpayOrderResponse,
  RazorpayPreferredMethod,
  RazorpayUpiPreference,
} from '../../types/payment';
import { buildRazorpayCheckoutOptions } from '../../utils/razorpayCheckoutOptions';

interface RazorpayCheckoutModalProps {
  visible: boolean;
  orderData: RazorpayOrderResponse | null;
  preferredMethod?: RazorpayPreferredMethod | null;
  upiPreference?: RazorpayUpiPreference;
  onSuccess: (response: {
    razorpay_payment_id: string;
    razorpay_order_id: string;
    razorpay_signature: string;
  }) => void;
  onDismiss: () => void;
  onFailure: (error: any) => void;
}

const EXTERNAL_PAYMENT_SCHEMES = [
  'upi://',
  'tez://',
  'gpay://',
  'phonepe://',
  'paytmmp://',
  'bhim://',
  'credpay://',
  'amazonpay://',
  'intent://',
];

function parseExternalPaymentUrl(rawUrl: string): {
  primaryUrl: string;
  fallbackUrl?: string;
  scheme: string;
} {
  const lower = rawUrl.toLowerCase();
  const matchedScheme = EXTERNAL_PAYMENT_SCHEMES.find((s) => lower.startsWith(s)) || '';
  if (!lower.startsWith('intent://')) {
    return { primaryUrl: rawUrl, scheme: matchedScheme.replace('://', '') || 'external' };
  }

  // Convert Android intent://pay?...#Intent;scheme=upi;package=...;end safely in case Linking.openURL(intent://) fails in Expo Go
  const hashIdx = rawUrl.indexOf('#Intent;');
  const basePart = hashIdx >= 0 ? rawUrl.slice('intent://'.length, hashIdx) : rawUrl.slice('intent://'.length);
  const metaPart = hashIdx >= 0 ? rawUrl.slice(hashIdx + '#Intent;'.length) : '';
  const schemeMatch = metaPart.match(/(?:^|;)scheme=([^;]+)/i);
  const targetScheme = schemeMatch?.[1] ? schemeMatch[1].trim() : 'upi';

  return {
    primaryUrl: rawUrl,
    fallbackUrl: `${targetScheme}://${basePart}`,
    scheme: targetScheme,
  };
}

const PREWARM_HTML = `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="utf-8" />
    <link rel="dns-prefetch" href="https://checkout.razorpay.com" />
    <link rel="preconnect" href="https://checkout.razorpay.com" crossorigin="anonymous" />
    <link rel="dns-prefetch" href="https://api.razorpay.com" />
    <link rel="preconnect" href="https://api.razorpay.com" crossorigin="anonymous" />
    <link rel="dns-prefetch" href="https://checkout-static-next.razorpay.com" />
    <link rel="preconnect" href="https://checkout-static-next.razorpay.com" crossorigin="anonymous" />
    <link rel="dns-prefetch" href="https://cdn.razorpay.com" />
    <link rel="preconnect" href="https://cdn.razorpay.com" crossorigin="anonymous" />
    <link rel="preload" as="image" href="https://cdn-icons-png.flaticon.com/512/3724/3724720.png" />
  </head>
  <body>
    <script async src="https://checkout.razorpay.com/v1/checkout.js" crossorigin="anonymous"></script>
  </body>
  </html>
`;

const PREWARM_SOURCE = {
  html: PREWARM_HTML,
  baseUrl: 'https://checkout.razorpay.com',
};

/**
 * Lightweight hidden WebView pre-warmer for native Android/iOS.
 * Boots Chromium WebView process and warms Razorpay CDN sockets + checkout.js HTTP disk cache
 * while the customer reviews checkout details — without creating any order or charging.
 */
export const RazorpayNativeWarmup: React.FC<{ active?: boolean }> = ({ active = true }) => {
  if (!active || Platform.OS === 'web') {
    return null;
  }

  return (
    <View pointerEvents="none" style={styles.prewarmWrapper}>
      <WebView
        source={PREWARM_SOURCE}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        cacheEnabled={true}
        cacheMode="LOAD_DEFAULT"
        thirdPartyCookiesEnabled={true}
        sharedCookiesEnabled={true}
        mixedContentMode="compatibility"
        style={styles.prewarmWebView}
      />
    </View>
  );
};

export const RazorpayCheckoutModal: React.FC<RazorpayCheckoutModalProps> = ({
  visible,
  orderData,
  preferredMethod = null,
  upiPreference = 'all',
  onSuccess,
  onDismiss,
  onFailure,
}) => {
  const insets = useSafeAreaInsets();
  const webViewRef = useRef<any>(null);
  const webViewMountAtRef = useRef<number>(0);
  const webViewLoadStartAtRef = useRef<number>(0);
  const userTouchedWebViewRef = useRef<boolean>(false);

  const amountInPaise = orderData
    ? orderData.amount_in_paise || Math.round(orderData.amount * 100)
    : 0;
  const orderKeyId = orderData?.key_id || '';
  const orderCurrency = orderData?.currency || 'INR';
  const fcOrderId = orderData?.freshcart_order_id || '';
  const rzpOrderId = orderData?.razorpay_order_id || '';

  const builtOptions = useMemo(
    () =>
      orderData
        ? buildRazorpayCheckoutOptions(orderData, preferredMethod, upiPreference)
        : null,
    [orderData, preferredMethod, upiPreference]
  );

  // Memoize HTML and WebView source by order identity so parent state re-renders never remount WebView
  const htmlContent = useMemo(() => {
    if (!rzpOrderId || !orderKeyId || !builtOptions) return '';
    return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
      <title>Razorpay Checkout</title>
      <link rel="dns-prefetch" href="https://checkout.razorpay.com" />
      <link rel="preconnect" href="https://checkout.razorpay.com" crossorigin="anonymous" />
      <link rel="dns-prefetch" href="https://api.razorpay.com" />
      <link rel="preconnect" href="https://api.razorpay.com" crossorigin="anonymous" />
      <link rel="dns-prefetch" href="https://checkout-static-next.razorpay.com" />
      <link rel="preconnect" href="https://checkout-static-next.razorpay.com" crossorigin="anonymous" />
      <link rel="dns-prefetch" href="https://cdn.razorpay.com" />
      <link rel="preconnect" href="https://cdn.razorpay.com" crossorigin="anonymous" />
      <style>
        * { box-sizing: border-box; }
        body {
          margin: 0;
          padding: 0;
          background: #f8fafc;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
          color: #0f172a;
        }
        #connecting-overlay {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          z-index: 1;
          padding: 24px;
          background: #f8fafc;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          text-align: center;
        }
        .spinner {
          width: 48px;
          height: 48px;
          border: 4px solid #e2e8f0;
          border-top: 4px solid #006b2c;
          border-radius: 50%;
          animation: spin 0.8s linear infinite;
          margin-bottom: 20px;
        }
        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
        h3 {
          font-size: 17px;
          font-weight: 700;
          margin: 0 0 8px;
          color: #0f172a;
        }
        p {
          font-size: 13px;
          color: #64748b;
          margin: 0;
        }
        .secure-badge {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: #ecfdf5;
          color: #006b2c;
          font-size: 12px;
          font-weight: 700;
          padding: 6px 12px;
          border-radius: 999px;
          margin-top: 16px;
          border: 1px solid #a7f3d0;
        }
      </style>
    </head>
    <body>
      <div id="connecting-overlay">
        <div class="spinner"></div>
        <h3>Connecting to Razorpay</h3>
        <p>Please complete payment in the secure Razorpay window...</p>
        <div class="secure-badge">
          <span>🔒 256-bit Bank-Grade Encryption</span>
        </div>
      </div>

      <script>
        var webViewInitT0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        var overlayHidden = false;
        function perfNow() {
          return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        }
        function sendToApp(msg) {
          if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
            window.ReactNativeWebView.postMessage(JSON.stringify(msg));
          }
        }
        sendToApp({ event: 'perf_overlay_state', state: 'shown', reason: 'webview_html_init', elapsedMs: 0 });

        window.__hideConnectingOverlay = function(reason) {
          if (overlayHidden) return;
          overlayHidden = true;
          try {
            var el = document.getElementById('connecting-overlay');
            if (el) {
              el.style.display = 'none';
              if (el.parentNode) {
                el.parentNode.removeChild(el);
              }
            }
            sendToApp({
              event: 'perf_overlay_state',
              state: 'hidden',
              reason: reason || 'unknown',
              elapsedMs: Math.round(perfNow() - webViewInitT0)
            });
          } catch (_) {}
        };
        function getSafeHostTimings() {
          try {
            if (!performance || !performance.getEntriesByType) return [];
            var entries = performance.getEntriesByType('resource') || [];
            var out = [];
            for (var i = 0; i < entries.length && out.length < 15; i++) {
              var e = entries[i];
              var host = '';
              try { host = new URL(e.name).hostname; } catch (_) {}
              if (host) {
                out.push({ host: host, durationMs: Math.round(e.duration) });
              }
            }
            return out;
          } catch (_) {
            return [];
          }
        }
        function safeMeasureRect(el) {
          try {
            var rect = el.getBoundingClientRect();
            var st = window.getComputedStyle ? window.getComputedStyle(el) : null;
            return {
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              visible: rect.width > 50 && rect.height > 50 && (!st || (st.display !== 'none' && st.visibility !== 'hidden'))
            };
          } catch (_) {
            return { width: 0, height: 0, visible: false };
          }
        }
        function hideInNextFrame(reason) {
          if (overlayHidden) return;
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(function() {
              window.__hideConnectingOverlay(reason);
            });
          } else {
            window.__hideConnectingOverlay(reason);
          }
        }
        function observeCheckoutIframe(baseT0) {
          try {
            var iframeTracked = false;
            var obs = null;
            var maxDisconnectTimer = setTimeout(function() {
              if (obs) obs.disconnect();
            }, 20000);

            // Listen for genuine cross-origin bridge messages from Razorpay iframe (origin host only, no payload logged)
            var bridgeMsgLogged = false;
            window.addEventListener('message', function(ev) {
              try {
                if (!ev || !ev.origin || ev.origin.indexOf('razorpay.com') === -1) return;
                if (!bridgeMsgLogged) {
                  bridgeMsgLogged = true;
                  var host = '';
                  try { host = new URL(ev.origin).hostname; } catch (_) {}
                  sendToApp({
                    event: 'perf_rzp_bridge_msg',
                    originHost: host || 'razorpay.com',
                    elapsedMs: Math.round(perfNow() - baseT0)
                  });
                }
                hideInNextFrame('razorpay_iframe_message');
              } catch (_) {}
            });

            function checkIframe() {
              var iframe = document.querySelector('iframe.razorpay-checkout-frame, iframe[src*="api.razorpay.com"], .razorpay-container iframe');
              if (!iframe || iframeTracked) return false;
              iframeTracked = true;

              var mountedAt = perfNow();
              var rectInfo = safeMeasureRect(iframe);
              var hasBackdrop = Boolean(document.querySelector('.razorpay-backdrop'));

              sendToApp({
                event: 'perf_iframe_mounted',
                iframeMountMs: Math.round(mountedAt - baseT0),
                iframeRect: { width: rectInfo.width, height: rectInfo.height },
                hasBackdrop: hasBackdrop
              });

              // Once Razorpay's own container, backdrop, and checkout iframe have mounted with visible bounds,
              // remove FreshCart's #connecting-overlay immediately so it never shines beneath .razorpay-backdrop
              // while Google Pay / UPI sheets appear.
              if (rectInfo.visible) {
                hideInNextFrame('iframe_mounted_visible');
              }

              iframe.addEventListener('load', function() {
                clearTimeout(maxDisconnectTimer);
                if (obs) obs.disconnect();
                hideInNextFrame('iframe_load');
                sendToApp({
                  event: 'perf_iframe_loaded',
                  iframeLoadMs: Math.round(perfNow() - baseT0),
                  hosts: getSafeHostTimings()
                });
              }, { once: true });
              return true;
            }
            if (!checkIframe() && typeof MutationObserver !== 'undefined') {
              obs = new MutationObserver(function() {
                if (checkIframe() && obs) obs.disconnect();
              });
              obs.observe(document.body, { childList: true, subtree: true });
            }
          } catch (_) {}
        }

        function startRazorpayCheckout() {
          try {
            var sdkLoadedAt = perfNow();
            if (typeof Razorpay !== 'function') {
              sendToApp({ event: 'error', message: 'Razorpay SDK failed to initialize.' });
              return;
            }
            var options = {
              key: ${JSON.stringify(orderKeyId)},
              amount: ${amountInPaise},
              currency: ${JSON.stringify(orderCurrency)},
              name: "FreshCart Grocery",
              description: ${JSON.stringify(`Order ${fcOrderId}`)},
              order_id: ${JSON.stringify(rzpOrderId)},
              image: "https://cdn-icons-png.flaticon.com/512/3724/3724720.png",
              prefill: ${JSON.stringify(builtOptions.prefill)},
              ${builtOptions.config ? `config: ${JSON.stringify(builtOptions.config)},` : ''}
              theme: {
                color: "#006b2c"
              },
              modal: {
                ondismiss: function() {
                  sendToApp({ event: 'dismissed' });
                }
              },
              handler: function(response) {
                sendToApp({
                  event: 'success',
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_signature: response.razorpay_signature
                });
              }
            };

            observeCheckoutIframe(webViewInitT0);
            var rzp = new Razorpay(options);

            rzp.on('payment.failed', function(resp) {
              sendToApp({
                event: 'failed',
                error: resp.error || { description: 'Payment authorization failed' }
              });
            });

            var openStartAt = perfNow();
            rzp.open();
            var openedAt = perfNow();
            sendToApp({
              event: 'perf',
              nativeSdkLoadMs: Math.round(sdkLoadedAt - webViewInitT0),
              nativeRzpOpenMs: Math.round(openedAt - openStartAt),
              nativeTotalMs: Math.round(openedAt - webViewInitT0)
            });
          } catch (err) {
            sendToApp({ event: 'error', message: err.message || 'Initialization failed' });
          }
        }
      </script>
      <script async src="https://checkout.razorpay.com/v1/checkout.js" crossorigin="anonymous" onload="startRazorpayCheckout()" onerror="sendToApp({ event: 'error', message: 'Failed to load Razorpay Checkout SDK.' })"></script>
    </body>
    </html>
  `;
  }, [rzpOrderId, fcOrderId, orderKeyId, amountInPaise, orderCurrency, builtOptions]);

  const webViewSource = useMemo(
    () => ({ html: htmlContent, baseUrl: 'https://checkout.razorpay.com' }),
    [htmlContent]
  );

  const handleShouldStartLoadWithRequest = useCallback(
    (request: any) => {
      const url = String(request?.url || '');
      if (!url || url.startsWith('http://') || url.startsWith('https://') || url === 'about:blank') {
        return true;
      }

      const parsed = parseExternalPaymentUrl(url);
      // Do not allow unsolicited UPI intent app-picker redirects on initial checkout boot unless the user explicitly chose UPI or interacted inside the checkout WebView
      if (preferredMethod !== 'upi' && !userTouchedWebViewRef.current) {
        console.warn('[RazorpayDiag][WebView] Prevented unsolicited external payment app launch before user selection:', {
          scheme: parsed.scheme,
          preferredMethod: preferredMethod || 'all',
        });
        return false;
      }

      // Launch external UPI / banking apps cleanly on Android/iOS (upi://, tez://, phonepe://, paytmmp://, intent://, etc.)
      webViewRef.current?.injectJavaScript('window.__hideConnectingOverlay && window.__hideConnectingOverlay("external_upi_intent"); true;');
      Linking.openURL(parsed.primaryUrl).catch(() => {
        if (parsed.fallbackUrl) {
          return Linking.openURL(parsed.fallbackUrl).catch(() => {
            console.warn('[RazorpayModal] Unable to open external payment app scheme:', parsed.scheme);
          });
        }
        console.warn('[RazorpayModal] Unable to open external payment app scheme:', parsed.scheme);
      });
      return false;
    },
    [preferredMethod]
  );

  useEffect(() => {
    if (!visible) {
      webViewMountAtRef.current = 0;
      webViewLoadStartAtRef.current = 0;
      userTouchedWebViewRef.current = false;
    } else {
      userTouchedWebViewRef.current = false;
    }
  }, [visible, rzpOrderId]);

  if (!visible || !orderData || Platform.OS === 'web') {
    return null;
  }

  if (webViewMountAtRef.current === 0) {
    webViewMountAtRef.current = Date.now();
  }

  const handleClose = () => {
    Alert.alert(
      'Cancel Payment?',
      'Are you sure you want to cancel payment? You can retry checkout anytime.',
      [
        { text: 'Continue Payment', style: 'cancel' },
        {
          text: 'Cancel',
          style: 'destructive',
          onPress: () => {
            webViewMountAtRef.current = 0;
            onDismiss();
          },
        },
      ]
    );
  };

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);

      if (data.event === 'success') {
        webViewMountAtRef.current = 0;
        onSuccess({
          razorpay_payment_id: data.razorpay_payment_id,
          razorpay_order_id: data.razorpay_order_id,
          razorpay_signature: data.razorpay_signature,
        });
      } else if (data.event === 'dismissed') {
        webViewMountAtRef.current = 0;
        onDismiss();
      } else if (data.event === 'failed') {
        webViewMountAtRef.current = 0;
        onFailure(data.error || { description: 'Payment failed' });
      } else if (
        data.event === 'perf' ||
        data.event === 'perf_overlay_state' ||
        data.event === 'perf_iframe_mounted' ||
        data.event === 'perf_iframe_loaded' ||
        data.event === 'perf_rzp_bridge_msg'
      ) {
        console.log('[RazorpayDiag][NativeWebView]', {
          event: data.event,
          state: data.state,
          reason: data.reason,
          elapsedMs: data.elapsedMs,
          originHost: data.originHost,
          nativeSdkLoadMs: data.nativeSdkLoadMs,
          nativeRzpOpenMs: data.nativeRzpOpenMs,
          nativeTotalMs: data.nativeTotalMs,
          iframeMountMs: data.iframeMountMs,
          iframeRect: data.iframeRect,
          hasBackdrop: data.hasBackdrop,
          iframeLoadMs: data.iframeLoadMs,
          hosts: data.hosts,
        });
      } else if (data.event === 'error') {
        webViewMountAtRef.current = 0;
        onFailure({ description: data.message || 'Payment checkout error' });
      }
    } catch (err: any) {
      console.warn('[RazorpayModal] Failed to parse message:', err.message);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent={false} onRequestClose={handleClose}>
      <View style={[styles.container, { paddingTop: Math.max(insets.top, 12) }]}>
        {/* In-App Header */}
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <View style={styles.secureIcon}>
              <Lock size={16} color="#006b2c" />
            </View>
            <View>
              <Text style={styles.headerTitle}>Razorpay Secure Checkout</Text>
              <Text style={styles.headerSubtitle}>
                {orderData.freshcart_order_id} • ₹{orderData.amount}
              </Text>
            </View>
          </View>
          <TouchableOpacity
            style={styles.closeBtn}
            onPress={handleClose}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityLabel="Close payment"
          >
            <X size={20} color="#64748b" />
          </TouchableOpacity>
        </View>

        {/* Security Banner */}
        <View style={styles.banner}>
          <ShieldCheck size={14} color="#006b2c" />
          <Text style={styles.bannerText}>
            Standard Razorpay Checkout • Cards, UPI, NetBanking & Wallets
          </Text>
        </View>

        {/* In-App WebView (progressive rendering without startInLoadingState overlay blocking iframe) */}
        <View
          style={styles.webViewWrapper}
          onTouchStartCapture={() => {
            userTouchedWebViewRef.current = true;
          }}
        >
          <WebView
            ref={webViewRef}
            key={orderData.razorpay_order_id}
            source={webViewSource}
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
            onMessage={handleMessage}
            onLoadStart={() => {
              webViewLoadStartAtRef.current = Date.now();
              console.log('[RazorpayDiag][WebView] onLoadStart:', {
                sinceMountMs: webViewMountAtRef.current ? webViewLoadStartAtRef.current - webViewMountAtRef.current : 0,
              });
            }}
            onLoadEnd={() => {
              const now = Date.now();
              console.log('[RazorpayDiag][WebView] onLoadEnd:', {
                webViewLoadMs: webViewLoadStartAtRef.current ? now - webViewLoadStartAtRef.current : 0,
                sinceMountMs: webViewMountAtRef.current ? now - webViewMountAtRef.current : 0,
              });
            }}
            onError={(syntheticEvent) => {
              const nativeEvent = syntheticEvent?.nativeEvent;
              console.error('[RazorpayDiag][WebView] onError:', {
                code: nativeEvent?.code,
                description: nativeEvent?.description,
              });
              webViewMountAtRef.current = 0;
              onFailure({
                description: nativeEvent?.description || 'Failed to load Razorpay payment window.',
              });
            }}
            onHttpError={(syntheticEvent) => {
              const nativeEvent = syntheticEvent?.nativeEvent;
              let host = '';
              try {
                host = nativeEvent?.url ? new URL(nativeEvent.url).hostname : '';
              } catch {}
              console.warn('[RazorpayDiag][WebView] onHttpError:', {
                statusCode: nativeEvent?.statusCode,
                description: nativeEvent?.description,
                host,
              });
            }}
            onRenderProcessGone={(syntheticEvent) => {
              const didCrash = Boolean(syntheticEvent?.nativeEvent?.didCrash);
              console.error('[RazorpayDiag][WebView] onRenderProcessGone:', { didCrash });
              webViewMountAtRef.current = 0;
              onFailure({
                description: 'Android WebView payment renderer restarted. Please retry checkout.',
              });
            }}
            javaScriptEnabled={true}
            domStorageEnabled={true}
            cacheEnabled={true}
            cacheMode="LOAD_DEFAULT"
            thirdPartyCookiesEnabled={true}
            sharedCookiesEnabled={true}
            mixedContentMode="compatibility"
            setSupportMultipleWindows={false}
            startInLoadingState={false}
            style={styles.webView}
          />
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#ffffff',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  secureIcon: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#f0fdf4',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#bbf7d0',
  },
  headerTitle: {
    fontSize: 15,
    fontWeight: '800',
    color: '#0f172a',
  },
  headerSubtitle: {
    fontSize: 12,
    color: '#64748b',
    marginTop: 2,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#f1f5f9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#f0fdf4',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#bbf7d0',
  },
  bannerText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#166534',
  },
  webViewWrapper: {
    flex: 1,
  },
  webView: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  prewarmWrapper: {
    position: 'absolute',
    width: 1,
    height: 1,
    opacity: 0.01,
    left: -9999,
    top: -9999,
    overflow: 'hidden',
  },
  prewarmWebView: {
    width: 1,
    height: 1,
  },
});
