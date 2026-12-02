import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { DarkTheme, DefaultTheme, NavigationContainer, type Theme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { ThemeProvider, useTheme } from '@trekk/ui-native';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useState } from 'react';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import type { RootStack, Tabs } from './nav';
import { ApplyScreen, PendingScreen } from './screens/Apply';
import { AccountScreen, EarningsScreen } from './screens/Earnings';
import { JobScreen } from './screens/Job';
import { SignInScreen } from './screens/SignIn';
import { WorkScreen } from './screens/Work';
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
        tabBarActiveTintColor: colors.link, tabBarInactiveTintColor: colors.textMuted,
      }}
    >
      <Tab.Screen name="Work" component={WorkScreen} options={{ title: 'Work' }} />
      <Tab.Screen name="Earnings" component={EarningsScreen} options={{ title: 'Earnings' }} />
      <Tab.Screen name="Account" component={AccountScreen} options={{ title: 'Account' }} />
    </Tab.Navigator>
  );
}

function Root({ tenantName }: { tenantName: string }) {
  const { colors, scheme } = useTheme();
  const { user, booting, profile, profileLoaded } = useApp();
  const navTheme = useMemo<Theme>(() => {
    const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
    return { ...base, colors: { ...base.colors, primary: colors.primary, background: colors.bg, card: colors.surface, text: colors.text, border: colors.border, notification: colors.primary } };
  }, [scheme, colors]);

  const plain = (child: React.ReactNode) => <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>{child}</SafeAreaView>;
  let body: React.ReactNode;
  if (booting || (user && !profileLoaded)) body = <Loading />;
  else if (!user) body = plain(<SignInScreen tenantName={tenantName ? `${tenantName} · Riders` : ''} />);
  else if (!profile) body = plain(<ApplyScreen />);
  else if (profile.status !== 'approved') body = plain(<PendingScreen />);
  else {
    body = (
      <Stack.Navigator>
        <Stack.Screen name="Tabs" component={HomeTabs} options={{ headerShown: false, title: 'Work' }} />
        <Stack.Screen name="Job" component={JobScreen} options={{ title: 'Job' }} />
      </Stack.Navigator>
    );
  }
  return (
    <NavigationContainer theme={navTheme} documentTitle={{ formatter: () => (tenantName ? `${tenantName} Rider` : 'Rider') }}>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      {body}
    </NavigationContainer>
  );
}
