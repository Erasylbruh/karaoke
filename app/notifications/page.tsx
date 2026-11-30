'use client';

import Link from 'next/link';
import { doc, updateDoc } from 'firebase/firestore';
import { useAuth } from '@/context/AuthContext';
import { useDataVersion } from '@/components/DataProvider';
import { db } from '@/lib/firebase';
import { getNotifications, markNotificationsRead } from '@/lib/storage';
import { notificationText } from '@/lib/notification-text';
import { toMillis } from '@/lib/moderation/time';
import { cols } from '@/lib/store';

export default function NotificationsPage() {
  const { user, isLoading } = useAuth();
  useDataVersion();

  if (isLoading) return <div className="pg"><p className="mu">Загрузка…</p></div>;
  if (!user) {
    return (
      <div className="pg" style={{ maxWidth: 520 }}>
        <h1 className="pg-h">Уведомления</h1>
        <p className="pg-sub">Войдите, чтобы просматривать свои уведомления.</p>
        <Link href="/login" className="bt pr">Войти</Link>
      </div>
    );
  }

  const items = getNotifications(user.id);
  const unread = items.filter((n) => !n.read).length;

  const markOneRead = async (id: string) => {
    cols.notifications.patch(id, { read: true });
    await updateDoc(doc(db, 'notifications', id), { read: true }).catch(() => undefined);
  };

  return (
    <div className="pg" style={{ maxWidth: 760 }}>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
        <div>
          <h1 className="pg-h">Уведомления</h1>
          <p className="pg-sub" style={{ marginBottom: 0 }}>
            Непрочитанных: {unread}
          </p>
        </div>
        {unread > 0 && (
          <button type="button" className="bt sm" onClick={() => markNotificationsRead(user.id)}>
            Отметить все прочитанными
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div className="card em2">У вас пока нет уведомлений.</div>
      ) : (
        <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {items.map((n) => {
            const ms = toMillis(n.createdAt);
            return (
              <li key={n.id} className="card" style={{ borderColor: n.read ? 'var(--ln)' : 'var(--ac)' }}>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div className="stack" style={{ gap: 4, flex: 1 }}>
                    <div className="sm" style={{ fontWeight: n.read ? 400 : 600 }}>
                      {notificationText(n)}
                    </div>
                    {(n.kind === 'strike' || n.kind === 'restriction' || n.kind === 'ban' || n.kind === 'report_decision' || n.kind === 'appeal_result') && (
                      <div>
                        <Link href="/appeal" className="lk sm">
                          Перейти к апелляциям
                        </Link>
                      </div>
                    )}
                    {ms !== null && <time className="mu sm">{new Date(ms).toLocaleString('ru-RU')}</time>}
                  </div>
                  {!n.read && (
                    <button type="button" className="bt sm gh" onClick={() => void markOneRead(n.id)}>
                      Прочитано
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
