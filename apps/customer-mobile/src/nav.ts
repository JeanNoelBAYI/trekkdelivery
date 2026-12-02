import type { NativeStackScreenProps } from '@react-navigation/native-stack';

export type RootStack = {
  Tabs: undefined;
  Store: { branchId: string; name: string };
  Product: { branchId: string; productId: string };
  Cart: { cartId: string };
  Checkout: { cartId: string };
  Order: { orderId: string; justPlaced?: boolean };
  Addresses: { picking?: boolean } | undefined;
  AddressForm: undefined;
  Support: undefined;
  SupportNew: { orderId?: string; orderNumber?: number };
  Ticket: { ticketId: string };
  Privacy: undefined;
};

export type Tabs = { Home: undefined; Orders: undefined; Account: undefined };

export type ScreenProps<K extends keyof RootStack> = NativeStackScreenProps<RootStack, K>;
