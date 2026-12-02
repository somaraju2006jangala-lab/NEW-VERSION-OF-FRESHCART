import React, { useState, useEffect, useMemo, Suspense } from 'react';
import { View, StyleSheet, ActivityIndicator, Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';

import { AuthProvider, useAuth } from './src/context/AuthContext';
import { CartProvider, useCart } from './src/context/CartContext';
import { PortalSelectionScreen } from './src/screens/PortalSelectionScreen';
import { StorefrontScreen } from './src/screens/customer/StorefrontScreen';
import type { RecipientInfo } from './src/screens/customer/RecipientDetailsScreen';
import type { DeliveryAddressInfo } from './src/screens/customer/DeliveryAddressScreen';
import { settingsApi } from './src/services/apiClient';
import { RazorpayMobileService } from './src/services/razorpayMobileService';
import { preloadRazorpayWebSdk } from './src/utils/razorpayWebSdk';
import { RazorpayNativeWarmup } from './src/components/payment/RazorpayCheckoutModal';

// Lazy-load non-initial portals and checkout steps so Expo Go evaluates only active screens at startup
const AdminLoginScreen = React.lazy(() =>
  import('./src/screens/admin/AdminLoginScreen').then((m) => ({ default: m.AdminLoginScreen }))
);
const AdminDashboardScreen = React.lazy(() =>
  import('./src/screens/admin/AdminDashboardScreen').then((m) => ({ default: m.AdminDashboardScreen }))
);
const EmployeeLoginScreen = React.lazy(() =>
  import('./src/screens/employee/EmployeeLoginScreen').then((m) => ({ default: m.EmployeeLoginScreen }))
);
const EmployeeDashboardScreen = React.lazy(() =>
  import('./src/screens/employee/EmployeeDashboardScreen').then((m) => ({ default: m.EmployeeDashboardScreen }))
);
const CartScreen = React.lazy(() =>
  import('./src/screens/customer/CartScreen').then((m) => ({ default: m.CartScreen }))
);
const RecipientDetailsScreen = React.lazy(() =>
  import('./src/screens/customer/RecipientDetailsScreen').then((m) => ({ default: m.RecipientDetailsScreen }))
);
const DeliveryAddressScreen = React.lazy(() =>
  import('./src/screens/customer/DeliveryAddressScreen').then((m) => ({ default: m.DeliveryAddressScreen }))
);
const ConfirmOrderScreen = React.lazy(() =>
  import('./src/screens/customer/ConfirmOrderScreen').then((m) => ({ default: m.ConfirmOrderScreen }))
);
const PaymentMethodScreen = React.lazy(() =>
  import('./src/screens/customer/PaymentMethodScreen').then((m) => ({ default: m.PaymentMethodScreen }))
);
const OrderConfirmationScreen = React.lazy(() =>
  import('./src/screens/customer/OrderConfirmationScreen').then((m) => ({ default: m.OrderConfirmationScreen }))
);
const CustomerOrdersScreen = React.lazy(() =>
  import('./src/screens/customer/CustomerOrdersScreen').then((m) => ({ default: m.CustomerOrdersScreen }))
);

type CustomerView =
  | 'storefront'
  | 'cart'
  | 'recipient-details'
  | 'delivery-address'
  | 'confirm-order'
  | 'payment-method'
  | 'confirmation'
  | 'orders';

function MainNavigator() {
  const { activePortal, setActivePortal, currentAdmin, currentEmployee, currentCustomer, isLoading } = useAuth();
  const { cart, subtotal } = useCart();

  // Sub-view inside customer portal
  const [customerView, setCustomerView] = useState<CustomerView>('storefront');
  const [confirmedOrder, setConfirmedOrder] = useState<any>(null);
  const [appliedCoupon, setAppliedCoupon] = useState<{ code: string; discount: number } | undefined>(
    undefined
  );

  // Non-blocking cart opener with automatic Razorpay backend warm-up & Expo Web SDK preload
  const handleOpenCart = () => {
    setCustomerView('cart');
    if (Platform.OS === 'web') {
      preloadRazorpayWebSdk();
    }
    // Lightweight warm-up ping so sleeping Render backend wakes up while customer is reviewing cart
    RazorpayMobileService.warmUpBackend().catch((err) => {
      console.warn('[RazorpayWarmUp] Warm-up probe non-blocking notice:', err);
    });
  };

  // Checkout sequence state: Cart -> Recipient Details -> Delivery Address -> Confirm Order -> Payment Method -> Confirmation
  const [checkoutRecipient, setCheckoutRecipient] = useState<RecipientInfo>({
    fullName: currentCustomer?.name || '',
    phone: currentCustomer?.phone || '',
    email: currentCustomer?.email || '',
  });

  const [checkoutAddressDetails, setCheckoutAddressDetails] = useState<DeliveryAddressInfo | null>(null);
  const [checkoutFormattedAddress, setCheckoutFormattedAddress] = useState<string>(
    currentCustomer?.address || ''
  );
  const [deliveryRules, setDeliveryRules] = useState<Array<{ minOrderAmount: number; deliveryCharge: number }>>([]);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  // Fetch delivery settings once for customer portal instead of re-fetching on every subtotal change
  useEffect(() => {
    if (activePortal !== 'customer' || settingsLoaded) return;
    let active = true;
    settingsApi
      .getSettings()
      .then((res) => {
        if (!active) return;
        setSettingsLoaded(true);
        if (res?.success && Array.isArray(res.settings?.deliveryChargeRules)) {
          setDeliveryRules(res.settings.deliveryChargeRules);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activePortal, settingsLoaded]);

  const deliveryCharge = useMemo(() => {
    if (!deliveryRules || deliveryRules.length === 0) return 40;
    const sorted = [...deliveryRules].sort((a, b) => a.minOrderAmount - b.minOrderAmount);
    let charge = 40;
    for (const rule of sorted) {
      if (subtotal >= rule.minOrderAmount) {
        charge = rule.deliveryCharge;
      }
    }
    return charge;
  }, [subtotal, deliveryRules]);

  // Keep recipient in sync if customer logs in
  React.useEffect(() => {
    if (currentCustomer) {
      setCheckoutRecipient((prev) => ({
        fullName: prev.fullName || currentCustomer.name || '',
        phone: prev.phone || currentCustomer.phone || '',
        email: prev.email || currentCustomer.email || '',
      }));
      if (!checkoutFormattedAddress && currentCustomer.address) {
        setCheckoutFormattedAddress(currentCustomer.address);
      }
    }
  }, [currentCustomer]);

  if (isLoading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#006b2c" />
      </View>
    );
  }

  // 1. Common Portal Selection Page (Entry Point)
  if (activePortal === 'selection') {
    return (
      <PortalSelectionScreen
        onSelectPortal={(portal) => {
          setActivePortal(portal);
          if (portal === 'customer') {
            setCustomerView('storefront');
          }
        }}
      />
    );
  }

  const screenFallback = (
    <View style={styles.loadingContainer}>
      <ActivityIndicator size="large" color="#006b2c" />
    </View>
  );

  // 2. Admin Portal Flow
  if (activePortal === 'admin') {
    return (
      <Suspense fallback={screenFallback}>
        {currentAdmin ? (
          <AdminDashboardScreen />
        ) : (
          <AdminLoginScreen onBackToSelection={() => setActivePortal('selection')} />
        )}
      </Suspense>
    );
  }

  // 3. Employee Portal Flow
  if (activePortal === 'employee') {
    return (
      <Suspense fallback={screenFallback}>
        {currentEmployee ? (
          <EmployeeDashboardScreen />
        ) : (
          <EmployeeLoginScreen onBackToSelection={() => setActivePortal('selection')} />
        )}
      </Suspense>
    );
  }

  // 4. Customer Portal Flow
  if (activePortal === 'customer') {
    const shouldPrewarmNative =
      Platform.OS !== 'web' &&
      (customerView === 'confirm-order' || customerView === 'payment-method');

    const renderCustomerView = () => {
      switch (customerView) {
        case 'cart':
          return (
            <CartScreen
              onBack={() => setCustomerView('storefront')}
              onProceedToCheckout={(coupon) => {
                setAppliedCoupon(coupon);
                setCustomerView('recipient-details');
              }}
            />
          );

        case 'recipient-details':
          return (
            <RecipientDetailsScreen
              initialRecipient={checkoutRecipient}
              onContinue={(recipient) => {
                setCheckoutRecipient(recipient);
                setCustomerView('delivery-address');
              }}
              onBack={() => setCustomerView('cart')}
            />
          );

        case 'delivery-address':
          return (
            <DeliveryAddressScreen
              initialAddress={
                checkoutAddressDetails || {
                  houseNo: '',
                  street: checkoutFormattedAddress || currentCustomer?.address || '',
                  city: 'Bengaluru',
                  state: 'Karnataka',
                  pinCode: '',
                }
              }
              savedAddresses={
                currentCustomer?.address
                  ? [
                      {
                        houseNo: 'Primary',
                        street: currentCustomer.address,
                        city: 'Bengaluru',
                        state: 'Karnataka',
                        pinCode: '560038',
                        type: 'Home',
                      },
                    ]
                  : []
              }
              onContinue={(formatted, details) => {
                setCheckoutFormattedAddress(formatted);
                setCheckoutAddressDetails(details);
                setCustomerView('confirm-order');
              }}
              onBack={() => setCustomerView('recipient-details')}
            />
          );

        case 'confirm-order':
          return (
            <ConfirmOrderScreen
              recipient={checkoutRecipient}
              deliveryAddress={checkoutFormattedAddress}
              appliedCoupon={appliedCoupon}
              deliveryCharge={deliveryCharge}
              onEditRecipient={() => setCustomerView('recipient-details')}
              onEditAddress={() => setCustomerView('delivery-address')}
              onProceedToPayment={() => setCustomerView('payment-method')}
              onBack={() => setCustomerView('delivery-address')}
            />
          );

        case 'payment-method':
          return (
            <PaymentMethodScreen
              recipient={checkoutRecipient}
              deliveryAddress={checkoutFormattedAddress}
              appliedCoupon={appliedCoupon}
              deliveryCharge={deliveryCharge}
              onOrderSuccess={(order) => {
                setConfirmedOrder(order);
                setAppliedCoupon(undefined);
                setCustomerView('confirmation');
              }}
              onBack={() => setCustomerView('confirm-order')}
            />
          );

        case 'confirmation':
          return (
            <OrderConfirmationScreen
              order={confirmedOrder}
              onTrackOrder={() => setCustomerView('orders')}
              onContinueShopping={() => setCustomerView('storefront')}
            />
          );

        case 'orders':
          return (
            <CustomerOrdersScreen
              targetOrderId={confirmedOrder?.id || confirmedOrder?.orderId}
              onBack={() => setCustomerView('storefront')}
            />
          );

        case 'storefront':
        default:
          return (
            <StorefrontScreen
              onOpenCart={handleOpenCart}
              onOpenOrders={() => setCustomerView('orders')}
              onBackToSelection={() => setActivePortal('selection')}
            />
          );
      }
    };

    return (
      <View style={styles.flexContainer}>
        <Suspense fallback={screenFallback}>{renderCustomerView()}</Suspense>
        {/* Single persistent native WebView pre-warmer across checkout summary and payment step */}
        <RazorpayNativeWarmup active={shouldPrewarmNative} />
      </View>
    );
  }

  return (
    <PortalSelectionScreen
      onSelectPortal={(portal) => setActivePortal(portal)}
    />
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <AuthProvider>
        <CartProvider>
          <MainNavigator />
        </CartProvider>
      </AuthProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  flexContainer: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: '#f8fafc',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
