import {
  RazorpayOrderResponse,
  RazorpayPreferredMethod,
  RazorpayUpiPreference,
} from '../types/payment';

export interface BuiltRazorpayOptions {
  prefill: {
    name: string;
    email: string;
    contact: string;
    method?: RazorpayPreferredMethod;
  };
  config?: {
    display: Record<string, any>;
  };
}

/**
 * Builds consistent Razorpay Checkout prefill and display config across Android WebView and Expo Web.
 * When no specific method is pre-selected, forces Razorpay's All Payment Options block
 * so mobile WebView never auto-launches the UPI quick-intent sheet unexpectedly.
 */
export function buildRazorpayCheckoutOptions(
  orderData: RazorpayOrderResponse,
  preferredMethod?: RazorpayPreferredMethod | null,
  upiPreference: RazorpayUpiPreference = 'all'
): BuiltRazorpayOptions {
  const prefill: BuiltRazorpayOptions['prefill'] = {
    name: orderData.customer?.name || 'Customer',
    email: orderData.customer?.email || 'customer@freshcart.com',
    contact: orderData.customer?.phone || '9999999999',
  };

  if (preferredMethod) {
    prefill.method = preferredMethod;
  }

  if (preferredMethod === 'upi' && upiPreference === 'qr') {
    return {
      prefill,
      config: {
        display: {
          hide: [{ method: 'upi', flows: ['intent'] }],
          preferences: { show_default_blocks: false },
        },
      },
    };
  }

  if (!preferredMethod) {
    return {
      prefill,
      config: {
        display: {
          blocks: {
            all_methods: {
              name: 'All Payment Options',
              instruments: [
                { method: 'upi' },
                { method: 'card' },
                { method: 'netbanking' },
                { method: 'wallet' },
              ],
            },
          },
          sequence: ['block.all_methods'],
          preferences: { show_default_blocks: false },
        },
      },
    };
  }

  return { prefill };
}

