import type { NativeStackScreenProps } from '@react-navigation/native-stack';

export type RootStack = {
  Tabs: undefined;
  Job: { jobId: string };
};

export type Tabs = { Work: undefined; Earnings: undefined; Account: undefined };

export type ScreenProps<K extends keyof RootStack> = NativeStackScreenProps<RootStack, K>;
