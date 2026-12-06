import { randomUUID } from 'node:crypto';
import { prisma } from '../prisma/client';
import { requireFirestoreDb } from '../config/firebase';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { createFirestoreModelDoc } from '../repositories/firestoreCoreRepository';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';

export type NotificationInput = {
  userId: string;
  title: string;
  message: string;
  type?: string;
  link?: string;
};

export const createNotification = async (input: NotificationInput) => {
  if (shouldReadFromFirestore('notifications')) {
    return createFirestoreModelDoc('notification', {
      userId: input.userId,
      title: input.title,
      message: input.message,
      type: input.type || 'INFO',
      link: input.link || null,
      isRead: false,
    });
  }
  return prisma.notification.create({
    data: {
      userId: input.userId,
      title: input.title,
      message: input.message,
      type: input.type || 'INFO',
      link: input.link || null,
    },
  });
};

export const createNotifications = async (items: NotificationInput[]) => {
  if (!items.length) return [];
  if (shouldReadFromFirestore('notifications')) {
    const db = requireFirestoreDb();
    const nowIso = new Date().toISOString();
    const created: any[] = [];
    for (let i = 0; i < items.length; i += 400) {
      const batch = db.batch();
      for (const item of items.slice(i, i + 400)) {
        const id = randomUUID();
        const doc = {
          id,
          userId: item.userId,
          title: item.title,
          message: item.message,
          type: item.type || 'INFO',
          link: item.link || null,
          isRead: false,
          createdAt: nowIso,
        };
        batch.set(db.collection(FIRESTORE_COLLECTIONS.notifications).doc(id), doc);
        created.push(doc);
      }
      await batch.commit();
    }
    return created;
  }
  return prisma.$transaction(
    items.map((item) =>
      prisma.notification.create({
        data: {
          userId: item.userId,
          title: item.title,
          message: item.message,
          type: item.type || 'INFO',
          link: item.link || null,
        },
      })
    )
  );
};
