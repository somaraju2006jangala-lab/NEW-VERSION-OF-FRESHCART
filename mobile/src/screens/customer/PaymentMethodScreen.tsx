import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  SafeAreaView,
  Alert,
  ActivityIndicator,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  CreditCard,
  Banknote,
  CheckCircle2,
  ShieldCheck,
  Lock,
  ArrowRight,
  Sparkles,
  Smartphone,
  Landmark,
  Wallet,
} from 'lucide-react-native';
import { Header } from '../../components/common/Header';
import { useCart } from '../../context/CartContext';
import { useAuth } from '../../context/AuthContext';
import { customerApi } from '../../services/apiClient';
import { RazorpayMobileService } from '../../services/razorpayMobileService';
import { RazorpayCheckoutModal } from '../../components/payment/RazorpayCheckoutModal';
import { RecipientInfo } from './RecipientDetailsScreen';
import {
  RazorpayOrderResponse,
  RazorpayPreferredMethod,
  RazorpayUpiPreference,
} from '../../types/payment';
import { loadRazorpayWebSdk, preloadRazorpayWebSdk } from '../../utils/razorpayWebSdk';

const RAZORPAY_PAYMENT_METHODS: Array<{
  id: RazorpayPreferredMethod;
  title: string;
  subtitle: string;
  badge?: string;
}> = [
  {
    id: 'upi',
    title: 'UPI',
    subtitle: 'Google Pay, PhonePe, Paytm, BHIM & QR',
    badge: 'Instant 0% Fee',
  },
  {
    id: 'card',
    title: 'Credit and Debit Cards',
    subtitle: 'Visa, Mastercard, RuPay & Maestro',
  },
  {
    id: 'netbanking',
    title: 'Net Banking',
    subtitle: 'SBI, HDFC, ICICI, Axis & 50+ Banks',
  },
  {
    id: 'wallet',
    title: 'Wallets',
    subtitle: 'Mobikwik, PayZapp & Supported Wallets',
  },
];

const UPI_APP_OPTIONS: Array<{ id: RazorpayUpiPreference; label: string }> = [
  { id: 'all', label: 'All UPI Apps' },
  { id: 'gpay', label: 'Google Pay' },
  { id: 'phonepe', label: 'PhonePe' },
  { id: 'paytm', label: 'Paytm' },
  { id: 'bhim', label: 'BHIM' },
  { id: 'qr', label: 'UPI QR' },
];

const METHOD_SHORT_LABELS: Record<RazorpayPreferredMethod, string> = {
  upi: 'UPI',
  card: 'Cards',
  netbanking: 'Net Banking',
  wallet: 'Wallets',
};

interface PaymentMethodScreenProps {
  recipient: RecipientInfo;
  deliveryAddress: string;
  appliedCoupon?: { code: string; discount: number };
  deliveryCharge: number;
  onOrderSuccess: (order: any) => void;
  onBack: () => void;
}

export const PaymentMethodScreen: React.FC<PaymentMethodScreenProps> = ({
  recipient,
  deliveryAddress,
  appliedCoupon,
  deliveryCharge,
  onOrderSuccess,
  onBack,
}) => {
  const insets = useSafeAreaInsets();
  const { cart, subtotal, clearCart } = useCart();
  const { currentCustomer, customerToken } = useAuth();

  const [selectedMethod, setSelectedMethod] = useState<'razorpay' | 'cod'>('razorpay');
  const [selectedRzpMethod, setSelectedRzpMethod] = useState<RazorpayPreferredMethod | null>(null);
  const [selectedUpiApp, setSelectedUpiApp] = useState<RazorpayUpiPreference>('all');
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStatus, setProcessingStatus] = useState<string>('');

  // Payment retry tracking
  const [paymentAttemptCount, setPaymentAttemptCount] = useState(0);

  // Razorpay Modal state
  const [razorpayOrder, setRazorpayOrder] = useState<RazorpayOrderResponse | null>(null);
  const [showRazorpayModal, setShowRazorpayModal] = useState(false);
  const isProcessingRef = useRef(false);
  const verifiedPaymentIdsRef = useRef<Set<string>>(new Set());
  const verifyingPaymentIdsRef = useRef<Set<string>>(new Set());

  // Preload official Razorpay Checkout.js on Expo Web / Safari so tap-to-open is instant
  useEffect(() => {
    if (Platform.OS === 'web') {
      preloadRazorpayWebSdk();
    }
  }, []);

  // Background readiness check when checkout opens or Razorpay is selected (never blocks UI or selection)
  useEffect(() => {
    if (selectedMethod === 'razorpay') {
      RazorpayMobileService.ensureBackendReady({
        background: true,
        maxWaitMs: 45000,
        probeTimeoutMs: 10000,
      }).catch(() => false);
    }
  }, [selectedMethod]);

  const discountAmount = appliedCoupon?.discount || 0;
  const finalPayableAmount = Math.max(0, subtotal - discountAmount + deliveryCharge);

  // Base FreshCart order ID - collision-free across checkout sessions
  const [freshcartOrderId] = useState(
    () => `#FC-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`
  );

  const showPaymentAlert = (title: string, message: string) => {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.alert === 'function') {
      window.alert(`${title}\n\n${message}`);
    } else {
      Alert.alert(title, message);
    }
  };

  // Gateway payment attempt identifier
  const currentAttemptId = paymentAttemptCount === 0
    ? freshcartOrderId
    : `${freshcartOrderId}-R${paymentAttemptCount}`;

  // Clean switching between payment methods
  const handleSelectMethod = (method: 'razorpay' | 'cod') => {
    setSelectedMethod(method);
    isProcessingRef.current = false;
    setIsProcessing(false);
    setProcessingStatus('');
  };

  // Handle Order Placement
  const handleProceedPayment = async () => {
    if (isProcessing || isProcessingRef.current) return;
    isProcessingRef.current = true;

    if (cart.length === 0) {
      isProcessingRef.current = false;
      Alert.alert('Empty Cart', 'Your cart is empty. Please add items to proceed.');
      return;
    }

    if (selectedMethod === 'cod') {
      // Cash on Delivery direct order creation
      setIsProcessing(true);
      setProcessingStatus('Confirming Cash on Delivery Order...');

      try {
        const orderPayload = {
          id: freshcartOrderId,
          orderId: freshcartOrderId,
          customerName: recipient.fullName.trim(),
          customerId: currentCustomer?.id || 'guest',
          customerEmail: recipient.email.trim() || 'customer@freshcart.com',
          customerPhone: recipient.phone.trim(),
          deliveryAddress: deliveryAddress.trim(),
          items: cart.map((c) => ({
            product: {
              id: c.product.id,
              title: c.product.title,
              price: c.selectedPrice !== undefined ? c.selectedPrice : c.product.price,
              unit: c.product.unit,
              image: c.product.image,
              category: c.product.category,
            },
            quantity: c.quantity,
            selectedPackSize: c.selectedPackSize,
            selectedPrice: c.selectedPrice,
          })),
          subtotal,
          discount: discountAmount,
          total: finalPayableAmount,
          couponCode: appliedCoupon?.code || '',
          status: 'CONFIRMED',
          paymentMethod: 'Cash on Delivery',
          paymentStatus: 'PENDING_COLLECTION',
          createdAt: new Date().toISOString(),
        };

        const res = await customerApi.placeOrder(orderPayload, customerToken || undefined);

        if (res && (res.success || res.order || res.orderId)) {
          const confirmedOrder = {
            ...orderPayload,
            ...(res.order || {}),
            total: (res.order && typeof res.order.total === 'number' && res.order.total > 0)
              ? res.order.total
              : finalPayableAmount,
          };
          clearCart();
          onOrderSuccess(confirmedOrder);
        } else {
          isProcessingRef.current = false;
          Alert.alert('Order Placement Failed', res?.error || 'Server rejected order submission. Please retry.');
          setIsProcessing(false);
        }
      } catch (err: any) {
        isProcessingRef.current = false;
        Alert.alert('Order Error', err.message || 'Failed to place order. Please try again.');
        setIsProcessing(false);
      }
      return;
    }

    // Razorpay Online Payment Flow
    setIsProcessing(true);
    setProcessingStatus('Creating Secure Razorpay Order...');
    setShowRazorpayModal(false);
    setRazorpayOrder(null);

    try {
      const payClickT0 = performance.now();

      // Reuse recent healthy check (0ms) or active warm-up probe (<=1500ms); avoid 65s blocking waits
      await RazorpayMobileService.prepareForFastCheckout(1500);

      const orderParams = {
        freshcart_order_id: currentAttemptId,
        items: cart.map((c) => ({
          id: c.product.id,
          title: c.product.title,
          price: c.selectedPrice !== undefined ? c.selectedPrice : c.product.price,
          selectedPrice: c.selectedPrice,
          quantity: c.quantity,
          selectedPackSize: c.selectedPackSize,
          unit: c.product.unit,
        })),
        appliedCoupon: appliedCoupon?.code || null,
        deliveryAddress: deliveryAddress.trim(),
        customer: {
          name: recipient.fullName.trim(),
          email: recipient.email.trim() || 'customer@freshcart.com',
          phone: recipient.phone.trim(),
        },
      };

      console.log('[PaymentScreen] Initiating createPaymentOrder with cart items:', orderParams.items);

      let sdkLoadMs = 0;
      const sdkPromise =
        Platform.OS === 'web'
          ? (() => {
              const sdkStart = performance.now();
              return loadRazorpayWebSdk().then((loaded) => {
                sdkLoadMs = Math.round(performance.now() - sdkStart);
                return loaded;
              });
            })()
          : Promise.resolve(true);

      const [orderData] = await Promise.all([
        RazorpayMobileService.createPaymentOrder(orderParams),
        sdkPromise,
      ]);
      const perfDiag = RazorpayMobileService.getLastDiagnostics();
      console.log('[RazorpayPerf][Mobile] Order ready to open modal:', {
        razorpay_order_id: orderData.razorpay_order_id,
        ...perfDiag,
        sdkLoadMs,
        totalPayToModalMs: Math.round(performance.now() - payClickT0),
      });

      const expectedRupees = Math.round(finalPayableAmount * 100) / 100;
      const expectedPaise = Math.round(expectedRupees * 100);
      const returnedRupees =
        typeof orderData.authoritativeTotal === 'number' && orderData.authoritativeTotal > 0
          ? Math.round(orderData.authoritativeTotal * 100) / 100
          : Math.round(Number(orderData.amount || 0) * 100) / 100;
      const returnedPaise =
        typeof orderData.amount_in_paise === 'number' && orderData.amount_in_paise > 0
          ? Math.round(orderData.amount_in_paise)
          : Math.round(returnedRupees * 100);

      if (
        expectedPaise <= 0 ||
        Math.round(returnedRupees * 100) !== expectedPaise ||
        returnedPaise !== expectedPaise
      ) {
        const mismatchMsg = `Payment amount mismatch detected: FreshCart payable total is ₹${expectedRupees}, but payment gateway returned ₹${returnedRupees}. Checkout was stopped before opening Razorpay.`;
        console.error('[PaymentScreen] ' + mismatchMsg, {
          expectedRupees,
          expectedPaise,
          returnedRupees,
          returnedPaise,
          orderData,
        });
        isProcessingRef.current = false;
        setRazorpayOrder(null);
        setShowRazorpayModal(false);
        setIsProcessing(false);
        setProcessingStatus('');
        setPaymentAttemptCount((prev) => prev + 1);
        showPaymentAlert('Payment Amount Mismatch', mismatchMsg);
        return;
      }

      setRazorpayOrder(orderData);
      setShowRazorpayModal(true);
      isProcessingRef.current = false;
      setIsProcessing(false);
      setProcessingStatus('');
    } catch (err: any) {
      console.error('[PaymentScreen] Order creation error:', err);
      isProcessingRef.current = false;
      setIsProcessing(false);
      setProcessingStatus('');
      setPaymentAttemptCount((prev) => prev + 1);
      showPaymentAlert(
        'Payment Initialization Failed',
        err?.message || 'Unable to create Razorpay payment order. Please try again.'
      );
    }
  };

  // Razorpay Payment Success Handler
  const handleRazorpaySuccess = async (response: {
    razorpay_payment_id: string;
    razorpay_order_id: string;
    razorpay_signature: string;
  }) => {
    const paymentId = String(response?.razorpay_payment_id || '').trim();
    const orderId = String(response?.razorpay_order_id || '').trim();
    const signature = String(response?.razorpay_signature || '').trim();

    if (!paymentId || !orderId || !signature) {
      isProcessingRef.current = false;
      setShowRazorpayModal(false);
      setRazorpayOrder(null);
      setIsProcessing(false);
      setProcessingStatus('');
      showPaymentAlert(
        'Payment Verification Error',
        'Incomplete Razorpay confirmation parameters received. Order was not marked paid.'
      );
      return;
    }

    // Prevent duplicate verification calls for the same payment ID
    if (verifiedPaymentIdsRef.current.has(paymentId) || verifyingPaymentIdsRef.current.has(paymentId)) {
      console.warn('[PaymentScreen] Ignoring duplicate verification trigger for payment:', paymentId);
      return;
    }
    verifyingPaymentIdsRef.current.add(paymentId);

    const activeOrderData = razorpayOrder;
    setShowRazorpayModal(false);
    setRazorpayOrder(null);
    setIsProcessing(true);
    setProcessingStatus('Authoritatively Verifying Payment...');

    try {
      const expectedRupees =
        Math.round(
          (finalPayableAmount > 0 ? finalPayableAmount : subtotal + deliveryCharge - discountAmount) * 100
        ) / 100;
      const expectedPaise = Math.round(expectedRupees * 100);

      if (
        activeOrderData?.razorpay_order_id &&
        orderId !== activeOrderData.razorpay_order_id
      ) {
        throw new Error(
          `Razorpay order ID mismatch (expected ${activeOrderData.razorpay_order_id}, got ${orderId}).`
        );
      }

      const orderPayload = {
        id: freshcartOrderId,
        orderId: freshcartOrderId,
        customerName: recipient.fullName.trim(),
        customerId: currentCustomer?.id || 'guest',
        customerEmail: recipient.email.trim() || 'customer@freshcart.com',
        customerPhone: recipient.phone.trim(),
        deliveryAddress: deliveryAddress.trim(),
        items: cart.map((c) => ({
          product: {
            id: c.product.id,
            title: c.product.title,
            price: c.selectedPrice !== undefined ? c.selectedPrice : c.product.price,
            unit: c.product.unit,
            image: c.product.image,
            category: c.product.category,
          },
          quantity: c.quantity,
          selectedPackSize: c.selectedPackSize,
          selectedPrice: c.selectedPrice,
        })),
        subtotal,
        discount: discountAmount,
        total: expectedRupees,
        couponCode: appliedCoupon?.code || '',
        status: 'CONFIRMED',
        paymentMethod: 'Online Payment (Razorpay)',
        paymentStatus: 'PAID',
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        verifiedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      };

      console.log('[PaymentScreen] Submitting payment verification:', {
        freshcart_order_id: freshcartOrderId,
        attemptOrderId: currentAttemptId,
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        expectedRupees,
        expectedPaise,
        currency: 'INR',
      });

      // 1. Authoritative backend signature, order, currency, and paise-amount verification
      const verifyRes = await RazorpayMobileService.verifyPayment({
        freshcart_order_id: currentAttemptId,
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
        expectedAmountInPaise: expectedPaise,
        expectedCurrency: 'INR',
        orderData: orderPayload,
      });

      if (!verifyRes || verifyRes.verified !== true) {
        throw new Error('Server did not confirm cryptographic payment verification.');
      }

      if (verifyRes.razorpay_order_id && verifyRes.razorpay_order_id !== orderId) {
        throw new Error('Verified payment order ID does not match the Razorpay checkout order.');
      }

      if (verifyRes.razorpay_payment_id && verifyRes.razorpay_payment_id !== paymentId) {
        throw new Error('Verified payment ID does not match the Razorpay payment.');
      }

      const verifiedCurrency = String(verifyRes.currency || 'INR').toUpperCase();
      if (verifiedCurrency !== 'INR') {
        throw new Error(`Invalid payment currency (${verifiedCurrency}); expected INR.`);
      }

      // Compute verified amount unambiguously in paise (prefer explicit amount_in_paise)
      let verifiedPaise = 0;
      if (typeof verifyRes.amount_in_paise === 'number' && verifyRes.amount_in_paise > 0) {
        verifiedPaise = Math.round(verifyRes.amount_in_paise);
      } else if (typeof verifyRes.amount === 'number' && verifyRes.amount > 0) {
        if (Math.round(verifyRes.amount) === expectedPaise && Math.round(expectedRupees) !== expectedPaise) {
          verifiedPaise = Math.round(verifyRes.amount);
        } else {
          verifiedPaise = Math.round(verifyRes.amount * 100);
        }
      }

      console.log('[PaymentScreen] Verification amount comparison:', {
        freshcart_order_id: freshcartOrderId,
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        expectedPaise,
        verifiedPaise,
        currency: verifiedCurrency,
        verified: verifyRes.verified,
      });

      if (expectedPaise <= 0 || verifiedPaise <= 0 || verifiedPaise !== expectedPaise) {
        throw new Error(
          `Verified payment amount (₹${(verifiedPaise / 100).toFixed(2)} / ${verifiedPaise} paise) does not match expected FreshCart total (₹${expectedRupees} / ${expectedPaise} paise).`
        );
      }

      const verifiedTotal = Math.round((verifiedPaise / 100) * 100) / 100;
      verifiedPaymentIdsRef.current.add(paymentId);

      // 2. Finalize order in MySQL only once (skip if /api/payment/verify already persisted it atomically)
      setProcessingStatus('Finalizing Confirmed Order...');
      let savedOrder = verifyRes.order || null;
      if (!verifyRes.orderSaved) {
        const res = await customerApi.placeOrder(
          {
            ...orderPayload,
            total: verifiedTotal,
            transactionId: verifyRes.transaction_id || paymentId,
          },
          customerToken || undefined
        );
        savedOrder = res?.order || null;
      }

      const confirmedOrder = {
        ...orderPayload,
        ...(savedOrder || {}),
        total:
          savedOrder && typeof savedOrder.total === 'number' && savedOrder.total > 0
            ? savedOrder.total
            : verifiedTotal,
        paymentStatus: 'PAID',
        paymentMethod: 'Online Payment (Razorpay)',
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        transactionId: verifyRes.transaction_id || paymentId,
      };

      clearCart();
      isProcessingRef.current = false;
      onOrderSuccess(confirmedOrder);
    } catch (err: any) {
      console.error('[PaymentScreen] Verification error:', err);
      isProcessingRef.current = false;
      setIsProcessing(false);
      setProcessingStatus('');
      setPaymentAttemptCount((prev) => prev + 1);
      showPaymentAlert(
        'Payment Verification Failed',
        err?.message || 'Unable to verify payment with backend. Please contact support if amount was debited.'
      );
    } finally {
      verifyingPaymentIdsRef.current.delete(paymentId);
    }
  };

  const handleRazorpayDismiss = () => {
    console.log('[PaymentScreen] Razorpay checkout dismissed by user.');
    isProcessingRef.current = false;
    setShowRazorpayModal(false);
    setRazorpayOrder(null);
    setIsProcessing(false);
    setProcessingStatus('');
    setPaymentAttemptCount((prev) => prev + 1);
  };

  const handleRazorpayFailure = (error: any) => {
    console.warn('[PaymentScreen] Razorpay payment failed/declined:', error);
    isProcessingRef.current = false;
    setShowRazorpayModal(false);
    setRazorpayOrder(null);
    setIsProcessing(false);
    setProcessingStatus('');
    setPaymentAttemptCount((prev) => prev + 1);
  };

  return (
    <SafeAreaView style={styles.container}>
      <Header title="Checkout" subtitle="Step 4 of 4: Payment Method" showBack onBack={onBack} />

      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Progress Indicator - 4 Steps */}
        <View style={styles.stepProgressRow}>
          <View style={styles.stepBadge}>
            <View style={styles.stepDoneCircle}>
              <CheckCircle2 size={16} color="#ffffff" />
            </View>
            <Text style={styles.stepLabelDone}>Recipient</Text>
          </View>
          <View style={[styles.stepLine, styles.stepLineDone]} />
          <View style={styles.stepBadge}>
            <View style={styles.stepDoneCircle}>
              <CheckCircle2 size={16} color="#ffffff" />
            </View>
            <Text style={styles.stepLabelDone}>Address</Text>
          </View>
          <View style={[styles.stepLine, styles.stepLineDone]} />
          <View style={styles.stepBadge}>
            <View style={styles.stepDoneCircle}>
              <CheckCircle2 size={16} color="#ffffff" />
            </View>
            <Text style={styles.stepLabelDone}>Confirm</Text>
          </View>
          <View style={[styles.stepLine, styles.stepLineDone]} />
          <View style={[styles.stepBadge, styles.stepActive]}>
            <Text style={styles.stepNumberActive}>4</Text>
            <Text style={styles.stepLabelActive}>Payment</Text>
          </View>
        </View>

        {/* Section Heading */}
        <Text style={styles.sectionTitle}>Select Payment Method</Text>

        {/* Option 1: Razorpay Online Payment */}
        <TouchableOpacity
          style={[styles.methodCard, selectedMethod === 'razorpay' && styles.methodCardActive]}
          activeOpacity={0.88}
          onPress={() => handleSelectMethod('razorpay')}
        >
          <View style={styles.methodHeader}>
            <View style={styles.methodLeft}>
              <View style={[styles.iconBox, selectedMethod === 'razorpay' && styles.iconBoxActive]}>
                <CreditCard size={22} color={selectedMethod === 'razorpay' ? '#006b2c' : '#64748b'} />
              </View>
              <View style={styles.methodInfo}>
                <View style={styles.titleRow}>
                  <Text style={styles.methodTitle}>Razorpay Secure Online</Text>
                  <View style={styles.recommendedBadge}>
                    <Sparkles size={10} color="#006b2c" />
                    <Text style={styles.recommendedText}>Recommended</Text>
                  </View>
                </View>
                <Text style={styles.methodSubtitle}>
                  UPI, Cards (Visa/Mastercard/RuPay), NetBanking & Wallets
                </Text>
              </View>
            </View>
            <View style={[styles.radio, selectedMethod === 'razorpay' && styles.radioActive]}>
              {selectedMethod === 'razorpay' && <View style={styles.radioInner} />}
            </View>
          </View>

          {selectedMethod === 'razorpay' && (
            <View style={styles.razorpayMethodsContainer}>
              <View style={styles.rzpMethodsHeader}>
                <Text style={styles.rzpMethodsHeading}>Choose Razorpay Payment Method</Text>
                <Text style={styles.rzpMethodsHint}>
                  {selectedRzpMethod ? METHOD_SHORT_LABELS[selectedRzpMethod] : 'All Options'}
                </Text>
              </View>

              <View style={styles.rzpMethodList}>
                {RAZORPAY_PAYMENT_METHODS.map((option) => {
                  const isActive = selectedRzpMethod === option.id;
                  const renderOptionIcon = () => {
                    const iconColor = isActive ? '#006b2c' : '#475569';
                    if (option.id === 'upi') return <Smartphone size={18} color={iconColor} />;
                    if (option.id === 'card') return <CreditCard size={18} color={iconColor} />;
                    if (option.id === 'netbanking') return <Landmark size={18} color={iconColor} />;
                    return <Wallet size={18} color={iconColor} />;
                  };

                  return (
                    <View
                      key={option.id}
                      style={[styles.rzpOptionCard, isActive && styles.rzpOptionCardActive]}
                    >
                      <TouchableOpacity
                        style={styles.rzpOptionRow}
                        activeOpacity={0.85}
                        onPress={() => {
                          setSelectedRzpMethod((prev) => (prev === option.id ? null : option.id));
                          if (option.id === 'upi' && !selectedUpiApp) {
                            setSelectedUpiApp('all');
                          }
                        }}
                      >
                        <View style={[styles.rzpOptionIconBox, isActive && styles.rzpOptionIconBoxActive]}>
                          {renderOptionIcon()}
                        </View>
                        <View style={styles.rzpOptionInfo}>
                          <View style={styles.rzpOptionTitleRow}>
                            <Text style={[styles.rzpOptionTitle, isActive && styles.rzpOptionTitleActive]}>
                              {option.title}
                            </Text>
                            {option.badge ? (
                              <View style={styles.rzpBadge}>
                                <Text style={styles.rzpBadgeText}>{option.badge}</Text>
                              </View>
                            ) : null}
                          </View>
                          <Text style={styles.rzpOptionSubtitle}>{option.subtitle}</Text>
                        </View>
                        <View style={[styles.rzpRadio, isActive && styles.rzpRadioActive]}>
                          {isActive && <View style={styles.rzpRadioInner} />}
                        </View>
                      </TouchableOpacity>

                      {option.id === 'upi' && isActive && (
                        <View style={styles.upiChipSection}>
                          <Text style={styles.upiChipLabel}>
                            UPI preference inside Razorpay (launches only after tapping Pay):
                          </Text>
                          <View style={styles.upiChipGrid}>
                            {UPI_APP_OPTIONS.map((upiOpt) => {
                              const upiActive = selectedUpiApp === upiOpt.id;
                              return (
                                <TouchableOpacity
                                  key={upiOpt.id}
                                  style={[styles.upiChip, upiActive && styles.upiChipActive]}
                                  activeOpacity={0.85}
                                  onPress={() => setSelectedUpiApp(upiOpt.id)}
                                >
                                  <Text style={[styles.upiChipText, upiActive && styles.upiChipTextActive]}>
                                    {upiOpt.label}
                                  </Text>
                                </TouchableOpacity>
                              );
                            })}
                          </View>
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>

              <View style={styles.razorpayPerksBox}>
                <View style={styles.perkRow}>
                  <CheckCircle2 size={14} color="#006b2c" />
                  <Text style={styles.perkText}>
                    {selectedRzpMethod
                      ? `Selected ${METHOD_SHORT_LABELS[selectedRzpMethod]} • Opens inside Razorpay Standard Checkout`
                      : 'Tap a method above or tap Pay Securely to view all options in Razorpay'}
                  </Text>
                </View>
                <View style={styles.perkRow}>
                  <ShieldCheck size={14} color="#006b2c" />
                  <Text style={styles.perkText}>100% Secure 256-bit Bank-Grade Encryption</Text>
                </View>
              </View>
            </View>
          )}
        </TouchableOpacity>

        {/* Option 2: Cash on Delivery (COD) */}
        <TouchableOpacity
          style={[styles.methodCard, selectedMethod === 'cod' && styles.methodCardActive]}
          activeOpacity={0.88}
          onPress={() => handleSelectMethod('cod')}
        >
          <View style={styles.methodHeader}>
            <View style={styles.methodLeft}>
              <View style={[styles.iconBox, selectedMethod === 'cod' && styles.iconBoxActive]}>
                <Banknote size={22} color={selectedMethod === 'cod' ? '#006b2c' : '#64748b'} />
              </View>
              <View style={styles.methodInfo}>
                <View style={styles.titleRow}>
                  <Text style={styles.methodTitle}>Cash on Delivery (COD)</Text>
                  <View style={styles.noOtpBadge}>
                    <Text style={styles.noOtpText}>No OTP Required</Text>
                  </View>
                </View>
                <Text style={styles.methodSubtitle}>
                  Pay at doorstep via Cash or Delivery Partner QR scan
                </Text>
              </View>
            </View>
            <View style={[styles.radio, selectedMethod === 'cod' && styles.radioActive]}>
              {selectedMethod === 'cod' && <View style={styles.radioInner} />}
            </View>
          </View>
        </TouchableOpacity>

        {/* Bill Breakdown Summary */}
        <View style={styles.billCard}>
          <Text style={styles.billHeading}>Payment Breakdown</Text>
          <View style={styles.billRow}>
            <Text style={styles.billLabel}>Cart Subtotal</Text>
            <Text style={styles.billValue}>₹{subtotal}</Text>
          </View>
          {discountAmount > 0 && (
            <View style={styles.billRow}>
              <Text style={[styles.billLabel, { color: '#006b2c' }]}>
                Coupon ({appliedCoupon?.code})
              </Text>
              <Text style={[styles.billValue, { color: '#006b2c' }]}>-₹{discountAmount}</Text>
            </View>
          )}
          <View style={styles.billRow}>
            <Text style={styles.billLabel}>Cold-Chain Delivery</Text>
            <Text style={styles.billValue}>
              {deliveryCharge === 0 ? 'FREE' : `₹${deliveryCharge}`}
            </Text>
          </View>
          <View style={styles.divider} />
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Total Payable Amount</Text>
            <Text style={styles.totalValue}>₹{finalPayableAmount}</Text>
          </View>
        </View>
      </ScrollView>

      {/* Bottom Action Bar */}
      <View style={[styles.bottomBar, { paddingBottom: Math.max(insets.bottom, 14) }]}>
        <View style={styles.bottomBarLeft}>
          <Text style={styles.bottomTotalLabel}>
            {selectedMethod === 'razorpay' && selectedRzpMethod
              ? `Via ${METHOD_SHORT_LABELS[selectedRzpMethod]}`
              : 'Total Amount'}
          </Text>
          <Text style={styles.bottomTotalValue}>₹{finalPayableAmount}</Text>
        </View>

        <TouchableOpacity
          style={[styles.payBtn, isProcessing && styles.payBtnDisabled]}
          activeOpacity={0.85}
          onPress={handleProceedPayment}
          disabled={isProcessing}
        >
          {isProcessing ? (
            <View style={styles.processingRow}>
              <ActivityIndicator size="small" color="#ffffff" />
              <Text style={styles.payBtnText}>
                {processingStatus || 'Processing...'}
              </Text>
            </View>
          ) : selectedMethod === 'razorpay' ? (
            <>
              <Lock size={17} color="#ffffff" />
              <Text style={styles.payBtnText}>
                {`Pay Securely ₹${finalPayableAmount}`}
              </Text>
              <ArrowRight size={16} color="#ffffff" />
            </>
          ) : (
            <>
              <CheckCircle2 size={18} color="#ffffff" />
              <Text style={styles.payBtnText}>{`Place Order (COD) • ₹${finalPayableAmount}`}</Text>
            </>
          )}
        </TouchableOpacity>
      </View>

      {/* In-App Razorpay Checkout Modal */}
      <RazorpayCheckoutModal
        visible={showRazorpayModal}
        orderData={razorpayOrder}
        preferredMethod={selectedRzpMethod}
        upiPreference={selectedUpiApp}
        onSuccess={handleRazorpaySuccess}
        onDismiss={handleRazorpayDismiss}
        onFailure={handleRazorpayFailure}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 30,
  },
  stepProgressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 14,
    paddingHorizontal: 8,
  },
  stepBadge: {
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 54,
  },
  stepActive: {},
  stepDoneCircle: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#006b2c',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepNumberActive: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#006b2c',
    color: '#ffffff',
    textAlign: 'center',
    lineHeight: 26,
    fontSize: 12,
    fontWeight: '800',
  },
  stepLabel: {
    fontSize: 10,
    color: '#94a3b8',
    fontWeight: '600',
    marginTop: 4,
  },
  stepLabelDone: {
    fontSize: 10,
    color: '#006b2c',
    fontWeight: '700',
    marginTop: 4,
  },
  stepLabelActive: {
    fontSize: 10,
    color: '#006b2c',
    fontWeight: '800',
    marginTop: 4,
  },
  stepLine: {
    width: 24,
    height: 2,
    backgroundColor: '#cbd5e1',
    marginHorizontal: 3,
    marginBottom: 14,
  },
  stepLineDone: {
    backgroundColor: '#006b2c',
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '800',
    color: '#0f172a',
    marginVertical: 10,
  },
  methodCard: {
    backgroundColor: '#ffffff',
    borderRadius: 16,
    padding: 16,
    borderWidth: 1.5,
    borderColor: '#e2e8f0',
    marginBottom: 12,
    shadowColor: '#000',
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 2,
  },
  methodCardActive: {
    borderColor: '#006b2c',
    backgroundColor: '#ffffff',
    shadowColor: '#006b2c',
    shadowOpacity: 0.08,
    shadowRadius: 8,
    elevation: 3,
  },
  methodHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  methodLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    paddingRight: 8,
  },
  iconBox: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: '#f1f5f9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBoxActive: {
    backgroundColor: '#f0fdf4',
  },
  methodInfo: {
    flex: 1,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  methodTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0f172a',
  },
  recommendedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#ecfdf5',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#a7f3d0',
  },
  recommendedText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#006b2c',
  },
  noOtpBadge: {
    backgroundColor: '#f0fdf4',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#bbf7d0',
  },
  noOtpText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#166534',
  },
  methodSubtitle: {
    fontSize: 11,
    color: '#64748b',
    marginTop: 4,
    lineHeight: 15,
  },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: '#cbd5e1',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioActive: {
    borderColor: '#006b2c',
  },
  radioInner: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: '#006b2c',
  },
  razorpayMethodsContainer: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: '#f1f5f9',
  },
  rzpMethodsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  rzpMethodsHeading: {
    fontSize: 12,
    fontWeight: '800',
    color: '#0f172a',
  },
  rzpMethodsHint: {
    fontSize: 11,
    fontWeight: '700',
    color: '#006b2c',
    backgroundColor: '#ecfdf5',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  rzpMethodList: {
    gap: 8,
  },
  rzpOptionCard: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#f8fafc',
    padding: 11,
  },
  rzpOptionCardActive: {
    borderColor: '#006b2c',
    backgroundColor: '#f0fdf4',
  },
  rzpOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  rzpOptionIconBox: {
    width: 34,
    height: 34,
    borderRadius: 9,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  rzpOptionIconBoxActive: {
    borderColor: '#a7f3d0',
    backgroundColor: '#ecfdf5',
  },
  rzpOptionInfo: {
    flex: 1,
  },
  rzpOptionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  rzpOptionTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0f172a',
  },
  rzpOptionTitleActive: {
    color: '#006b2c',
  },
  rzpBadge: {
    backgroundColor: '#dcfce7',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 5,
  },
  rzpBadgeText: {
    fontSize: 9,
    fontWeight: '700',
    color: '#166534',
  },
  rzpOptionSubtitle: {
    fontSize: 11,
    color: '#64748b',
    marginTop: 2,
  },
  rzpRadio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    borderColor: '#cbd5e1',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ffffff',
  },
  rzpRadioActive: {
    borderColor: '#006b2c',
  },
  rzpRadioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#006b2c',
  },
  upiChipSection: {
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#dcfce7',
  },
  upiChipLabel: {
    fontSize: 10,
    fontWeight: '600',
    color: '#166534',
    marginBottom: 8,
  },
  upiChipGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  upiChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#bbf7d0',
  },
  upiChipActive: {
    backgroundColor: '#006b2c',
    borderColor: '#006b2c',
  },
  upiChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#166534',
  },
  upiChipTextActive: {
    color: '#ffffff',
  },
  razorpayPerksBox: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#f1f5f9',
    gap: 6,
  },
  perkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  perkText: {
    fontSize: 11,
    color: '#166534',
    fontWeight: '600',
  },
  billCard: {
    backgroundColor: '#ffffff',
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    marginVertical: 8,
  },
  billHeading: {
    fontSize: 14,
    fontWeight: '800',
    color: '#0f172a',
    marginBottom: 10,
  },
  billRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginVertical: 4,
  },
  billLabel: {
    fontSize: 13,
    color: '#64748b',
  },
  billValue: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0f172a',
  },
  divider: {
    height: 1,
    backgroundColor: '#f1f5f9',
    marginVertical: 10,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  totalLabel: {
    fontSize: 14,
    fontWeight: '800',
    color: '#0f172a',
  },
  totalValue: {
    fontSize: 18,
    fontWeight: '800',
    color: '#006b2c',
  },
  bottomBar: {
    backgroundColor: '#ffffff',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderTopWidth: 1,
    borderTopColor: '#e2e8f0',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
  },
  bottomBarLeft: {
    justifyContent: 'center',
  },
  bottomTotalLabel: {
    fontSize: 11,
    color: '#64748b',
    fontWeight: '600',
  },
  bottomTotalValue: {
    fontSize: 18,
    fontWeight: '800',
    color: '#0f172a',
  },
  payBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: '#006b2c',
    borderRadius: 14,
    height: 48,
    paddingHorizontal: 12,
  },
  payBtnDisabled: {
    opacity: 0.7,
  },
  processingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  payBtnText: {
    fontSize: 14,
    fontWeight: '800',
    color: '#ffffff',
  },
});

