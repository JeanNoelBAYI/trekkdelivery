import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { DarkTheme, DefaultTheme, NavigationContainer, type Theme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { ThemeProvider, useTheme } from '@trekk/ui-native';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useState } from 'react';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import type { RootStack, Tabs } from './nav';
import { AccountScreen } from './screens/Account';
import { AddressesScreen, AddressFormScreen } from './screens/Addresses';
import { CartScreen } from './screens/Cart';
import { CheckoutScreen } from './screens/Checkout';
import { HomeScreen } from './screens/Home';
import { OrderScreen, OrdersScreen } from './screens/Order';
import { PrivacyScreen } from './screens/Privacy';
import { ProductScreen } from './screens/Product';
import { SignInScreen } from './screens/SignIn';
import { StoreScreen } from './screens/Store';
import { SupportNewScreen, SupportScreen, TicketScreen } from './screens/Support';
import { client } from './session';
import { AppStateProvider, useApp } from './state';
import { Loading } from './ui';

const Stack = createNativeStackNavigator<RootStack>();
const Tab = createBottomTabNavigator<Tabs>();

export default function App() {
  const [brand, setBrand] = useState<string | null>(null);
  const [tenantName, setTenantName] = useState('');
  useEffect(() => {
    client.call(client.api.GET('/tenant')).then((t) => { setBrand(t.branding.primaryColor); setTenantName(t.name); }).catch(() => undefined);
  }, []);
  return (
    <SafeAreaProvider>
      <ThemeProvider brand={{ primary: brand }}>
        <AppStateProvider>
          <Root tenantName={tenantName} />
        </AppStateProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function HomeTabs() {
  const { colors } = useTheme();
  return (
    <Tab.Navigator
      screenOptions={{
        tabBarIcon: () => null, tabBarIconStyle: { display: 'none' }, tabBarLabelStyle: { fontSize: 15, fontWeight: '600' },
        // Theme text colours (AA on the tab bar), not the library's grey.
        tabBarActiveTintColor: colors.link, tabBarInactiveTintColor: colors.textMuted,
      }}
    >
      <Tab.Screen name="Home" component={HomeScreen} options={{ title: 'Stores' }} />
      <Tab.Screen name="Orders" component={OrdersScreen} options={{ title: 'Orders' }} />
      <Tab.Screen name="Account" component={AccountScreen} options={{ title: 'Account' }} />
    </Tab.Navigator>
  );
}

function Root({ tenantName }: { tenantName: string }) {
  const { colors, scheme } = useTheme();
  const { user, booting } = useApp();
  // React Navigation chrome in the tenant's colours.
  const navTheme = useMemo<Theme>(() => {
    const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
    return { ...base, colors: { ...base.colors, primary: colors.primary, background: colors.bg, card: colors.surface, text: colors.text, border: colors.border, notification: colors.primary } };
  }, [scheme, colors]);

  return (
    <NavigationContainer theme={navTheme} documentTitle={{ formatter: () => tenantName || 'Delivery' }}>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      {booting ? <Loading /> : !user ? (
        <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}><SignInScreen tenantName={tenantName} /></SafeAreaView>
      ) : (
        <Stack.Navigator>
          <Stack.Screen name="Tabs" component={HomeTabs} options={{ headerShown: false, title: 'Home' }} />
          <Stack.Screen name="Store" component={StoreScreen} options={{ title: '' }} />
          <Stack.Screen name="Product" component={ProductScreen} options={{ presentation: 'modal', title: '' }} />
          <Stack.Screen name="Cart" component={CartScreen} options={{ title: 'Your cart' }} />
          <Stack.Screen name="Checkout" component={CheckoutScreen} options={{ title: 'Checkout' }} />
          <Stack.Screen name="Order" component={OrderScreen} options={{ title: 'Order' }} />
          <Stack.Screen name="Addresses" component={AddressesScreen} options={{ title: 'Delivery addresses' }} />
          <Stack.Screen name="AddressForm" component={AddressFormScreen} options={{ title: 'New address' }} />
          <Stack.Screen name="Support" component={SupportScreen} options={{ title: 'Help and support' }} />
          <Stack.Screen name="SupportNew" component={SupportNewScreen} options={{ title: 'Ask for help' }} />
          <Stack.Screen name="Ticket" component={TicketScreen} options={{ title: 'Request' }} />
          <Stack.Screen name="Privacy" component={PrivacyScreen} options={{ title: 'Privacy and data' }} />
        </Stack.Navigator>
      )}
    </NavigationContainer>
  );
}
