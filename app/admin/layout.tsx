'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { Users, Music, Disc3, ShieldCheck, BarChart3, Flag, Tags, Scale } from 'lucide-react';
import { doc, setDoc } from 'firebase/firestore';
import { useAuth } from '@/context/AuthContext';
import SideNav from '@/components/layout/SideNav';
import Tutorial from '@/components/ui/Tutorial';
import { db } from '@/lib/firebase';

const ICON = { width: 16, height: 16 };

function LegacyAdminAccess({ uid, profileId, children }: { uid: string; profileId: string; children: React.ReactNode }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    let current = true;
    void setDoc(doc(db, 'legacyAdminProfiles', uid), { profileId }).then(
      () => { if (current) setStatus('ready'); },
      () => { if (current) setStatus('error'); },
    );
    return () => { current = false; };
  }, [uid, profileId]);

  if (status === 'ready') return children;
  if (status === 'error') return <p role="alert">Не удалось подтвердить права администратора. Обновите страницу.</p>;
  return <p role="status">Проверяем права администратора…</p>;
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const { user, isAdmin, isStaff, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="shell" aria-busy="true">
        <div />
        <div className="main" />
      </div>
    );
  }
  if (!isStaff) {
    return (
      <div className="pg" style={{ maxWidth: 520 }}>
        <h1 className="pg-h">Нужны права модератора или администратора</h1>
        <p className="pg-sub">Этот раздел доступен только модераторам и администраторам.</p>
        <Link href="/login" className="bt pr">Войти</Link>
      </div>
    );
  }

  const navItems = [
    { href: '/admin/reports', label: 'Жалобы', icon: <Flag {...ICON} /> },
    { href: '/admin/appeals', label: 'Апелляции', icon: <Scale {...ICON} /> },
    { href: '/admin/users', label: 'Пользователи', icon: <Users {...ICON} /> },
    { href: '/admin/tracks', label: 'Треки', icon: <Music {...ICON} /> },
    { href: '/admin/audio', label: 'Аудио', icon: <Disc3 {...ICON} /> },
    ...(isAdmin
      ? [
          { href: '/admin/genres', label: 'Жанры', icon: <Tags {...ICON} /> },
          { href: '/admin/admins', label: 'Админы', icon: <ShieldCheck {...ICON} /> },
        ]
      : []),
    { href: '/admin/analytics', label: 'Аналитика', icon: <BarChart3 {...ICON} /> },
  ];

  return (
    <div className="shell">
      <Tutorial
        page="admin"
        steps={[
          { title: 'Панель модерации', text: 'Выберите раздел в боковой панели: жалобы, апелляции, пользователи, треки, жанры или аналитика.' },
          { title: 'Горизонтальные вкладки', text: 'Внутри раздела вкладки переключают статус: например, актуальные жалобы и архив.' },
          { title: 'Поиск', text: 'Пользователей ищите по email или UID, треки — по названию или автору.' },
        ]}
      />
      <SideNav title="Модерация" items={navItems} />
      <div className="main">
        {user?.uid && user.uid !== user.id && isAdmin ? (
          <LegacyAdminAccess key={user.uid} uid={user.uid} profileId={user.id}>{children}</LegacyAdminAccess>
        ) : children}
      </div>
    </div>
  );
}
