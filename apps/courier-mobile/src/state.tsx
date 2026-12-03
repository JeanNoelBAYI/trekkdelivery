import { isApiError, type Schemas } from '@trekk/api-client';
import * as Location from 'expo-location';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { registerPush, unregisterPush } from './lib/push';
import { client, setSessionExpiredHandler } from './session';

export type User = Schemas['PublicUser'];
export type Profile = Schemas['CourierProfile'];
export interface Fix { lat: number; lng: number; accuracyM?: number; heading?: number; speedKmh?: number; at: string }

interface AppState {
  user: User | null;
  setUser: (u: User | null) => void;
  booting: boolean;
  /** null: signed in but never applied. */
  profile: Profile | null;
  profileLoaded: boolean;
  reloadProfile: () => Promise<Profile | null>;
  setProfile: (p: Profile) => void;
  /** Latest GPS fix from the phone (also sent to the API while online). */
  position: Fix | null;
  locationError: string | null;
  /** Ask for permission and get one fix now (going online needs it). */
  locate: () => Promise<Fix | null>;
  /** True while a job is in progress: GPS is sent every 4 s instead of every 15 s. */
  setOnJob: (v: boolean) => void;
  /** Development builds only: pretend to be at this point instead of using GPS (demos and device tests outside Lagos). */
  testLocation: { lat: number; lng: number; label: string } | null;
  setTestLocation: (l: { lat: number; lng: number; label: string } | null) => void;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AppState | null>(null);

const toFix = (l: Location.LocationObject): Fix => ({
  lat: l.coords.latitude, lng: l.coords.longitude,
  ...(l.coords.accuracy != null ? { accuracyM: Math.round(l.coords.accuracy) } : {}),
  ...(l.coords.heading != null && l.coords.heading >= 0 ? { heading: Math.round(l.coords.heading) % 360 } : {}),
  ...(l.coords.speed != null && l.coords.speed >= 0 ? { speedKmh: Math.round(l.coords.speed * 3.6) } : {}),
  at: new Date(l.timestamp || Date.now()).toISOString(),
});

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [position, setPosition] = useState<Fix | null>(null);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [onJob, setOnJob] = useState(false);
  const [testLocation, setTestLocation] = useState<{ lat: number; lng: number; label: string } | null>(null);
  const buffer = useRef<Fix[]>([]);

  useEffect(() => {
    setSessionExpiredHandler(() => setUser(null));
    (async () => {
      if (await client.auth.isSignedIn()) setUser(await client.call(client.api.GET('/me')).catch(() => null));
      setBooting(false);
    })();
  }, []);

  const reloadProfile = useCallback(async () => {
    try {
      const p = await client.call(client.api.GET('/courier/me'));
      // Approval grants the courier role: refresh the token so the new permissions apply now.
      if (p.status === 'approved' && profile?.status !== 'approved') await client.refresh().catch(() => undefined);
      setProfile(p);
      return p;
    } catch (e) {
      if (isApiError(e, 'NOT_FOUND')) setProfile(null);
      else throw e;
      return null;
    } finally {
      setProfileLoaded(true);
    }
  }, [profile?.status]);

  useEffect(() => {
    if (user) void reloadProfile().catch(() => setProfileLoaded(true));
    else { setProfile(null); setProfileLoaded(false); }
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  const locate = useCallback(async () => {
    setLocationError(null);
    if (testLocation) {
      const fix = { lat: testLocation.lat, lng: testLocation.lng, accuracyM: 5, at: new Date().toISOString() };
      setPosition(fix);
      return fix;
    }
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') { setLocationError('Location permission is needed to receive jobs.'); return null; }
      const fix = toFix(await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }));
      setPosition(fix);
      return fix;
    } catch {
      setLocationError('Could not get your location. Check that location is on.');
      return null;
    }
  }, [testLocation]);

  // While online: watch the position and send it in batches (adaptive: 4 s on a job, 15 s idle; 10 m filter).
  const online = !!profile?.online;
  useEffect(() => {
    if (!online) return;
    let sub: Location.LocationSubscription | null = null;
    let cancelled = false;
    const every = onJob ? 4000 : 15000;
    if (testLocation) {
      // Test location: report the same point on the usual schedule.
      const t = setInterval(() => {
        const fix = { lat: testLocation.lat, lng: testLocation.lng, accuracyM: 5, at: new Date().toISOString() };
        setPosition(fix);
        client.call(client.api.POST('/courier/location', { body: { points: [fix] } })).catch(() => undefined);
      }, every);
      return () => clearInterval(t);
    }
    (async () => {
      const perm = await Location.getForegroundPermissionsAsync();
      if (perm.status !== 'granted' || cancelled) return;
      sub = await Location.watchPositionAsync({ accuracy: Location.Accuracy.High, timeInterval: every, distanceInterval: 10 }, (l) => {
        const fix = toFix(l);
        setPosition(fix);
        buffer.current.push(fix);
      });
    })().catch(() => setLocationError('Location tracking stopped. Check that location is on.'));
    const flush = setInterval(() => {
      const points = buffer.current.splice(0, 100);
      if (!points.length) return;
      client.call(client.api.POST('/courier/location', { body: { points } }))
        .catch(() => { buffer.current.unshift(...points.slice(-20)); }); // keep the newest few for the next try
    }, every);
    return () => { cancelled = true; sub?.remove(); clearInterval(flush); };
  }, [online, onJob, testLocation]);

  // Push notifications follow the signed-in person on this device.
  const userId = user?.id ?? null;
  useEffect(() => { if (userId) void registerPush(client); }, [userId]);

  const signOut = useCallback(async () => {
    await unregisterPush(client);
    await client.auth.logout().catch(() => undefined);
    setUser(null);
  }, []);

  const value = useMemo<AppState>(() => ({
    user, setUser, booting, profile, profileLoaded, reloadProfile, setProfile, position, locationError, locate, setOnJob, testLocation, setTestLocation, signOut,
  }), [user, booting, profile, profileLoaded, reloadProfile, position, locationError, locate, testLocation, signOut]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const s = useContext(Ctx);
  if (!s) throw new Error('useApp outside AppStateProvider');
  return s;
}
