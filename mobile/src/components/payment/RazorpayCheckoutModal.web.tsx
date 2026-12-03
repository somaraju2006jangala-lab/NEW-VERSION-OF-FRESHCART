import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Modal,
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import { X, ShieldCheck, Lock, RefreshCw } from 'lucide-react-native';
import {
  RazorpayOrderResponse,
  RazorpayPreferredMethod,
  RazorpayUpiPreference,
} from '../../types/payment';
import { buildRazorpayCheckoutOptions } from '../../utils/razorpayCheckoutOptions';
import { loadRazorpayWebSdk, observeRazorpayWebCheckoutReady } from '../../utils/razorpayWebSdk';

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

/**
 * No-op native warmup export on Expo Web (Expo Web uses preloadRazorpayWebSdk instead).
 */
export const RazorpayNativeWarmup: React.FC<{ active?: boolean }> = () => null;

/**
 * Browser-compatible Razorpay Checkout (Expo Web / Safari / Chrome).
 * Uses the official Razorpay Checkout.js SDK instead of react-native-webview.
 */
export const RazorpayCheckoutModal: React.FC<RazorpayCheckoutModalProps> = ({
  visible,
  orderData,
  preferredMethod = null,
  upiPreference = 'all',
  onSuccess,
  onDismiss,
  onFailure,
}) => {
  const [sdkState, setSdkState] = useState<'idle' | 'loading' | 'open' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string>('');

  const activeRzpRef = useRef<any>(null);
  const settledRef = useRef<boolean>(false);

  const onSuccessRef = useRef(onSuccess);
  const onDismissRef = useRef(onDismiss);
  const onFailureRef = useRef(onFailure);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onDismissRef.current = onDismiss;
    onFailureRef.current = onFailure;
  }, [onSuccess, onDismiss, onFailure]);

  const closeActiveInstance = useCallback(() => {
    if (activeRzpRef.current && typeof activeRzpRef.current.close === 'function') {
      try {
        activeRzpRef.current.close();
      } catch {
        // ignore close errors on already-closed Razorpay overlays
      }
    }
    activeRzpRef.current = null;
  }, []);

  const launchCheckout = useCallback(async () => {
    if (!visible || !orderData) return;

    settledRef.current = false;
    closeActiveInstance();
    setErrorMessage('');

    const modalLaunchT0 = performance.now();
    const needsLoad = typeof window === 'undefined' || typeof window.Razorpay !== 'function';
    if (needsLoad) {
      setSdkState('loading');
    }

    try {
      const sdkStart = performance.now();
      const loaded = await loadRazorpayWebSdk();
      const sdkLoadMs = Math.round(performance.now() - sdkStart);
      if (!loaded || typeof window === 'undefined' || typeof window.Razorpay !== 'function') {
        throw new Error('Unable to load Razorpay Checkout SDK. Please check your internet connection.');
      }

      if (settledRef.current) return;

      const amountInPaise = orderData.amount_in_paise || Math.round(orderData.amount * 100);
      const builtOptions = buildRazorpayCheckoutOptions(orderData, preferredMethod, upiPreference);

      const options = {
        key: orderData.key_id,
        amount: amountInPaise,
        currency: orderData.currency || 'INR',
        name: 'FreshCart Grocery',
        description: `Order ${orderData.freshcart_order_id}`,
        order_id: orderData.razorpay_order_id,
        image: 'https://cdn-icons-png.flaticon.com/512/3724/3724720.png',
        prefill: builtOptions.prefill,
        ...(builtOptions.config ? { config: builtOptions.config } : {}),
        theme: {
          color: '#006b2c',
        },
        modal: {
          ondismiss: () => {
            if (settledRef.current) return;
            settledRef.current = true;
            activeRzpRef.current = null;
            setSdkState('idle');
            onDismissRef.current();
          },
        },
        handler: (response: any) => {
          if (settledRef.current) return;
          settledRef.current = true;
          activeRzpRef.current = null;
          setSdkState('idle');
          onSuccessRef.current({
            razorpay_payment_id: response.razorpay_payment_id,
            razorpay_order_id: response.razorpay_order_id || orderData.razorpay_order_id,
            razorpay_signature: response.razorpay_signature,
          });
        },
      };

      const rzp = new window.Razorpay(options);

      rzp.on('payment.failed', (resp: any) => {
        if (settledRef.current) return;
        settledRef.current = true;
        closeActiveInstance();
        setSdkState('idle');
        onFailureRef.current(resp?.error || { description: 'Payment authorization failed' });
      });

      activeRzpRef.current = rzp;
      // Hide RN-Web modal wrapper once Razorpay's responsive overlay mounts so Safari touch events stay unobstructed
      const openStart = performance.now();
      observeRazorpayWebCheckoutReady(modalLaunchT0, { sdkLoadMs });
      setSdkState('open');
      rzp.open();
      console.log('[RazorpayPerf][ExpoWebModal] Checkout launched:', {
        sdkLoadMs,
        checkoutOpenMs: Math.round(performance.now() - openStart),
        modalToOpenMs: Math.round(performance.now() - modalLaunchT0),
      });
    } catch (err: any) {
      if (settledRef.current) return;
      setSdkState('error');
      setErrorMessage(err?.message || 'Unable to launch Razorpay Checkout.');
    }
  }, [visible, orderData, preferredMethod, upiPreference, closeActiveInstance]);

  useEffect(() => {
    if (visible && orderData) {
      launchCheckout();
    } else {
      settledRef.current = true;
      closeActiveInstance();
      setSdkState('idle');
      setErrorMessage('');
    }

    return () => {
      closeActiveInstance();
    };
  }, [visible, orderData, launchCheckout, closeActiveInstance]);

  const handleCancelLoadingOrError = () => {
    settledRef.current = true;
    closeActiveInstance();
    setSdkState('idle');
    onDismissRef.current();
  };

  // Once Razorpay's own responsive browser overlay is open, keep RN Modal unmounted
  // so Safari/Chrome interacts directly with Razorpay's checkout iframe.
  if (!visible || !orderData || (sdkState !== 'loading' && sdkState !== 'error')) {
    return null;
  }

  return (
    <Modal visible={true} animationType="fade" transparent={true} onRequestClose={handleCancelLoadingOrError}>
      <View style={styles.overlay}>
        <View style={styles.card}>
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
              onPress={handleCancelLoadingOrError}
              accessibilityLabel="Cancel payment"
            >
              <X size={18} color="#64748b" />
            </TouchableOpacity>
          </View>

          {sdkState === 'loading' ? (
            <View style={styles.body}>
              <ActivityIndicator size="large" color="#006b2c" />
              <Text style={styles.statusTitle}>Opening Razorpay Checkout</Text>
              <Text style={styles.statusSubtitle}>
                Loading secure browser payment window...
              </Text>
              <View style={styles.securePill}>
                <ShieldCheck size={14} color="#006b2c" />
                <Text style={styles.securePillText}>256-bit Bank-Grade Encryption</Text>
              </View>
            </View>
          ) : (
            <View style={styles.body}>
              <Text style={styles.errorTitle}>Unable to Open Payment Window</Text>
              <Text style={styles.statusSubtitle}>{errorMessage}</Text>
              <View style={styles.actionRow}>
                <TouchableOpacity style={styles.cancelBtn} onPress={handleCancelLoadingOrError}>
                  <Text style={styles.cancelBtnText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.retryBtn} onPress={launchCheckout}>
                  <RefreshCw size={15} color="#ffffff" />
                  <Text style={styles.retryBtnText}>Retry</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  card: {
    width: '100%',
    maxWidth: 400,
    backgroundColor: '#ffffff',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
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
    fontSize: 14,
    fontWeight: '800',
    color: '#0f172a',
  },
  headerSubtitle: {
    fontSize: 12,
    color: '#64748b',
    marginTop: 2,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#f1f5f9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    padding: 24,
    alignItems: 'center',
    gap: 12,
  },
  statusTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#0f172a',
    marginTop: 4,
    textAlign: 'center',
  },
  errorTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#dc2626',
    textAlign: 'center',
  },
  statusSubtitle: {
    fontSize: 13,
    color: '#64748b',
    textAlign: 'center',
    lineHeight: 18,
  },
  securePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#f0fdf4',
    borderWidth: 1,
    borderColor: '#bbf7d0',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginTop: 6,
  },
  securePillText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#006b2c',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    width: '100%',
    marginTop: 8,
  },
  cancelBtn: {
    flex: 1,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#f8fafc',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#475569',
  },
  retryBtn: {
    flex: 1,
    height: 44,
    borderRadius: 12,
    backgroundColor: '#006b2c',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  retryBtnText: {
    fontSize: 14,
    fontWeight: '800',
    color: '#ffffff',
  },
});
