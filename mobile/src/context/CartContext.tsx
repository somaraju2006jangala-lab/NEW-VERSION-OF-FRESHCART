import React, { createContext, useContext, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { CartItem, Product } from '../types';
import { useAuth } from './AuthContext';
import { customerApi } from '../services/apiClient';

interface CartContextType {
  cart: CartItem[];
  addToCart: (product: Product, quantity?: number, packSize?: string, packPrice?: number) => void;
  updateQuantity: (productId: string, quantity: number, packSize?: string) => void;
  removeFromCart: (productId: string, packSize?: string) => void;
  clearCart: () => void;
  syncCart: (items: CartItem[]) => void;
  syncCartWithCatalog: (catalogProducts: Product[]) => void;
  itemCount: number;
  subtotal: number;
}

const STORAGE_CART_KEY = 'freshcart_mobile_cart_v1';

const CartContext = createContext<CartContextType | undefined>(undefined);

function normalizeCartItems(items: CartItem[]): CartItem[] {
  return items.map((it: CartItem) => {
    const packs = Array.isArray(it.product?.packSizes) ? it.product.packSizes : [];
    const normSize = String(it.selectedPackSize || '').trim().toLowerCase();
    const matchedPack = normSize
      ? packs.find((p) => String(p.size || '').trim().toLowerCase() === normSize)
      : undefined;

    if (matchedPack && typeof matchedPack.price === 'number' && matchedPack.price > 0) {
      return {
        ...it,
        selectedPackSize: matchedPack.size,
        selectedPrice: matchedPack.price,
      };
    }

    if (!normSize && typeof it.selectedPrice === 'number' && it.selectedPrice > 0 && packs.length > 0) {
      const matchedByPrice = packs.find(
        (p) => typeof p.price === 'number' && Math.round(p.price * 100) === Math.round(it.selectedPrice! * 100)
      );
      if (matchedByPrice) {
        return {
          ...it,
          selectedPackSize: matchedByPrice.size,
          selectedPrice: matchedByPrice.price,
        };
      }
    }

    const resolvedPrice = it.selectedPrice !== undefined ? it.selectedPrice : it.product?.price || 0;
    return {
      ...it,
      selectedPrice: resolvedPrice,
    };
  });
}

export const CartProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { customerToken } = useAuth();
  const [cart, setCart] = useState<CartItem[]>([]);
  const hasHydratedRef = useRef(false);

  const syncCartWithCatalog = useCallback((catalogProducts: Product[]) => {
    if (!Array.isArray(catalogProducts) || catalogProducts.length === 0) return;
    setCart((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next = prev.map((item) => {
        const liveProduct = catalogProducts.find((p) => p.id === item.product.id);
        if (!liveProduct) return item;

        const packs = Array.isArray(liveProduct.packSizes) ? liveProduct.packSizes : [];
        const normSize = String(item.selectedPackSize || liveProduct.unit || '').trim().toLowerCase();
        const matchedPack = normSize
          ? packs.find((ps) => String(ps.size || '').trim().toLowerCase() === normSize)
          : undefined;
        const resolvedPackSize = matchedPack?.size || item.selectedPackSize || liveProduct.unit;
        const resolvedPrice =
          matchedPack && typeof matchedPack.price === 'number' && matchedPack.price > 0
            ? matchedPack.price
            : liveProduct.price;

        if (
          item.selectedPrice !== resolvedPrice ||
          item.selectedPackSize !== resolvedPackSize ||
          item.product.price !== liveProduct.price
        ) {
          changed = true;
        }

        return {
          ...item,
          product: liveProduct,
          selectedPackSize: resolvedPackSize,
          selectedPrice: resolvedPrice,
        };
      });
      return changed ? next : prev;
    });
  }, []);

  // Load saved cart from local storage and reconcile prices only if saved cart has items
  useEffect(() => {
    let active = true;
    let hydratedHasItems = false;
    AsyncStorage.getItem(STORAGE_CART_KEY)
      .then((saved) => {
        if (active && saved) {
          try {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed) && parsed.length > 0) {
              hydratedHasItems = true;
              setCart(normalizeCartItems(parsed));
            }
          } catch {}
        }
      })
      .catch(() => {})
      .finally(() => {
        hasHydratedRef.current = true;
        if (!hydratedHasItems) return;
        customerApi
          .getAllProducts()
          .then((liveProducts) => {
            if (active && Array.isArray(liveProducts) && liveProducts.length > 0) {
              syncCartWithCatalog(liveProducts);
            }
          })
          .catch(() => {});
      });
    return () => {
      active = false;
    };
  }, [syncCartWithCatalog]);

  // Save cart to local storage after initial hydration completes
  useEffect(() => {
    if (!hasHydratedRef.current) return;
    AsyncStorage.setItem(STORAGE_CART_KEY, JSON.stringify(cart)).catch(() => {});
  }, [cart]);

  // Sync cart from MySQL when authenticated
  useEffect(() => {
    if (customerToken) {
      customerApi
        .getCart(customerToken)
        .then((res: any) => {
          if (res?.success && Array.isArray(res.items) && res.items.length > 0) {
            setCart(normalizeCartItems(res.items));
          }
        })
        .catch(() => {});
    }
  }, [customerToken]);

  const addToCart = (product: Product, quantity: number = 1, packSize?: string, packPrice?: number) => {
    setCart((prev) => {
      const packs = Array.isArray(product.packSizes) ? product.packSizes : [];
      const firstAvailPack =
        packs.find((ps) => ps.isAvailable !== false && (ps.stock === undefined || ps.stock > 0)) ||
        packs[0];
      const targetSize = packSize || firstAvailPack?.size;
      const matchedPack = targetSize
        ? packs.find((ps) => ps.size.trim().toLowerCase() === targetSize.trim().toLowerCase())
        : undefined;
      const targetPrice =
        packPrice !== undefined
          ? packPrice
          : matchedPack && typeof matchedPack.price === 'number'
          ? matchedPack.price
          : product.price;

      const existingIndex = prev.findIndex(
        (item) => item.product.id === product.id && (targetSize ? item.selectedPackSize === targetSize : true)
      );

      if (existingIndex >= 0) {
        const updated = [...prev];
        const newQty = updated[existingIndex].quantity + quantity;
        updated[existingIndex] = {
          ...updated[existingIndex],
          quantity: newQty,
          selectedPackSize: targetSize || updated[existingIndex].selectedPackSize,
          selectedPrice: targetPrice,
        };
        // Backend sync
        if (customerToken) {
          customerApi
            .saveCartItem(customerToken, product.id, newQty, targetSize, targetPrice)
            .catch(() => {});
        }
        return updated;
      }

      const newItem: CartItem = {
        product,
        quantity,
        selectedPackSize: targetSize,
        selectedPrice: targetPrice,
      };

      if (customerToken) {
        customerApi
          .saveCartItem(customerToken, product.id, quantity, targetSize, targetPrice)
          .catch(() => {});
      }

      return [...prev, newItem];
    });
  };

  const updateQuantity = (productId: string, quantity: number, packSize?: string) => {
    setCart((prev) => {
      if (quantity <= 0) {
        if (customerToken) {
          customerApi.removeCartItem(customerToken, productId).catch(() => {});
        }
        return prev.filter(
          (item) => !(item.product.id === productId && (packSize ? item.selectedPackSize === packSize : true))
        );
      }

      const updated = prev.map((item) => {
        if (item.product.id === productId && (packSize ? item.selectedPackSize === packSize : true)) {
          if (customerToken) {
            customerApi
              .saveCartItem(customerToken, productId, quantity, item.selectedPackSize, item.selectedPrice)
              .catch(() => {});
          }
          return { ...item, quantity };
        }
        return item;
      });
      return updated;
    });
  };

  const removeFromCart = (productId: string, packSize?: string) => {
    setCart((prev) =>
      prev.filter((item) => !(item.product.id === productId && (packSize ? item.selectedPackSize === packSize : true)))
    );
    if (customerToken) {
      customerApi.removeCartItem(customerToken, productId).catch(() => {});
    }
  };

  const clearCart = () => {
    setCart([]);
    if (customerToken) {
      customerApi.clearCart(customerToken).catch(() => {});
    }
  };

  const syncCart = (items: CartItem[]) => {
    if (Array.isArray(items)) {
      setCart(items);
    }
  };

  const itemCount = useMemo(
    () => cart.reduce((sum, item) => sum + item.quantity, 0),
    [cart]
  );

  const subtotal = useMemo(
    () =>
      cart.reduce((sum, item) => {
        const price = item.selectedPrice !== undefined ? item.selectedPrice : item.product.price;
        return sum + price * item.quantity;
      }, 0),
    [cart]
  );

  const contextValue = useMemo<CartContextType>(
    () => ({
      cart,
      addToCart,
      updateQuantity,
      removeFromCart,
      clearCart,
      syncCart,
      syncCartWithCatalog,
      itemCount,
      subtotal,
    }),
    [cart, itemCount, subtotal, syncCartWithCatalog]
  );

  return (
    <CartContext.Provider value={contextValue}>
      {children}
    </CartContext.Provider>
  );
};

export const useCart = () => {
  const context = useContext(CartContext);
  if (!context) throw new Error('useCart must be used within a CartProvider');
  return context;
};
