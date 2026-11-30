'use client';

import { Suspense, useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';

function BanGateInner({
  banners,
  children,
}: {
  banners?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { isBanned, isLoading } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const onAppealPage = pathname === '/appeal';

  useEffect(() => {
    if (!isLoading && isBanned && !onAppealPage) {
      router.replace('/appeal');
    }
  }, [isLoading, isBanned, onAppealPage, router]);

  if (isBanned && !onAppealPage) {
    return (
      <div className="pg" style={{ maxWidth: 520, paddingTop: 64 }}>
        <div className="card">
          <h1 className="pg-h" style={{ fontSize: 22 }}>Доступ ограничен</h1>
          <p className="pg-sub">Перенаправление на страницу апелляции…</p>
        </div>
      </div>
    );
  }

  return (
    <>
      {!isBanned ? banners : null}
      {children}
    </>
  );
}

export default function BanGate({
  banners,
  children,
}: {
  banners?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Suspense
      fallback={
        <>
          {banners}
          {children}
        </>
      }
    >
      <BanGateInner banners={banners}>{children}</BanGateInner>
    </Suspense>
  );
}
