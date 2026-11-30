'use client';

import { usePathname } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';

export default function SiteChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { isBanned } = useAuth();
  if (isBanned) return null;
  return pathname.startsWith('/karaoke/') ? null : children;
}
