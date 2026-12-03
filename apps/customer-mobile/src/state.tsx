import type { Schemas } from '@trekk/api-client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { registerPush, unregisterPush } from './lib/push';
import { client, setSessionExpiredHandler } from './session';

export type User = Schemas['PublicUser'];
export type Address = Schemas['Address'];

interface AppState {
  user: User | null;
  booting: boolean;
  setUser: (u: User | null) => void;
  addresses: Address[];
  /** The address the customer is shopping for. Defaults to their default address. */
  address: Address | null;
  chooseAddress: (id: string) => void;
  reloadAddresses: () => Promise<Address[]>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AppState | null>(null);

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [chosenId, setChosenId] = useState<string | null>(null);

  const reloadAddresses = useCallback(async () => {
    const r = await client.call(client.api.GET('/me/addresses'));
    setAddresses(r.data);
    return r.data;
  }, []);

  useEffect(() => {
    setSessionExpiredHandler(() => setUser(null));
    (async () => {
      if (await client.auth.isSignedIn()) setUser(await client.call(client.api.GET('/me')).catch(() => null));
      setBooting(false);
    })();
  }, []);

  useEffect(() => {
    if (user) reloadAddresses().catch(() => undefined);
    else { setAddresses([]); setChosenId(null); }
  }, [user, reloadAddresses]);

  const address = useMemo(
    () => addresses.find((a) => a.id === chosenId) ?? addresses.find((a) => a.isDefault) ?? addresses[0] ?? null,
    [addresses, chosenId],
  );

  // Push notifications follow the signed-in person on this device.
  const userId = user?.id ?? null;
  useEffect(() => { if (userId) void registerPush(client); }, [userId]);

  const signOut = useCallback(async () => {
    await unregisterPush(client);
    await client.auth.logout().catch(() => undefined);
    setUser(null);
  }, []);

  const value = useMemo<AppState>(
    () => ({ user, booting, setUser, addresses, address, chooseAddress: setChosenId, reloadAddresses, signOut }),
    [user, booting, addresses, address, reloadAddresses, signOut],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const s = useContext(Ctx);
  if (!s) throw new Error('useApp outside AppStateProvider');
  return s;
}
