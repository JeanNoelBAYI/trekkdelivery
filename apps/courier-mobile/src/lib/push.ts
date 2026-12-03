import type { TrekkClient } from '@trekk/api-client';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

/**
 * Push notifications through Expo (Android FCM, iOS APNs). The token needs the app's EAS project id, which
 * each tenant build sets; Expo Go on Android cannot receive remote pushes (SDK 53+), so there it is skipped
 * quietly and the app keeps polling as before.
 */
let current: string | null = null;

if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
  });
}

export async function registerPush(client: TrekkClient): Promise<string | null> {
  if (Platform.OS === 'web' || !Device.isDevice) return null;
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('default', { name: 'Orders and jobs', importance: Notifications.AndroidImportance.HIGH, sound: 'default' });
    }
    let { status } = await Notifications.getPermissionsAsync();
    if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status;
    if (status !== 'granted') return null;
    const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
    const projectId = extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    if (!projectId) return null;
    const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    await client.call(client.api.PUT('/me/push-token', {
      body: { pushToken: token, platform: Platform.OS === 'ios' ? 'ios' : 'android', ...(Constants.expoConfig?.version ? { appVersion: Constants.expoConfig.version } : {}) },
    }));
    current = token;
    return token;
  } catch {
    return null;
  }
}

/** On sign-out: this device stops receiving the previous person's notifications. */
export async function unregisterPush(client: TrekkClient): Promise<void> {
  if (!current) return;
  const token = current;
  current = null;
  await client.call(client.api.DELETE('/me/push-token', { body: { pushToken: token } })).catch(() => undefined);
}

/** True once this device has a push token registered with the API. */
export const hasPush = () => current !== null;

/** Calls fn when a job-offer push arrives while the app is open. Returns the unsubscribe function. */
export function onJobPush(fn: () => void): () => void {
  if (Platform.OS === 'web') return () => {};
  const sub = Notifications.addNotificationReceivedListener((n) => {
    if ((n.request.content.data as { kind?: string } | undefined)?.kind === 'courier.offer') fn();
  });
  return () => sub.remove();
}
