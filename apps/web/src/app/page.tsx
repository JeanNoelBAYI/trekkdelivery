import { redirect } from 'next/navigation';

/** Phase 2a has no storefront yet: send visitors to their account (which sends them to sign-in if needed). */
export default function Home() {
  redirect('/account');
}
