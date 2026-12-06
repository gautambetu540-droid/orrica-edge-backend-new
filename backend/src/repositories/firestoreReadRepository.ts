import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';
import { PRISMA_TO_FIRESTORE_MAPPINGS, type CollectionMappingSpec } from '../migration/firestoreSchema';

/**
 * Internal read-only foundation for phased migration. Not an authorization
 * boundary: callers must enforce existing role and tenant scoping before use.
 * Deliberately not wired to production routes until domain parity is tested.
 */
export class FirestoreReadRepository {
  private readonly spec: CollectionMappingSpec;

  constructor(model: string, private readonly database: () => Firestore = requireFirestoreDb) {
    const spec = PRISMA_TO_FIRESTORE_MAPPINGS.find(item => item.prismaModel === model);
    if (!spec) throw new Error('Unsupported Firestore model');
    this.spec = spec;
  }

  async findById(id: string): Promise<Record<string, unknown> | null> {
    if (!id || id.includes('/') || id === '.' || id === '..') {
      throw new Error('Invalid document ID');
    }
    const snapshot = await this.database().collection(this.spec.firestoreCollection).doc(id).get();
    if (!snapshot.exists) return null;
    const data = snapshot.data();
    if (!data || data.id !== id) throw new Error('Firestore document identity mismatch');
    return data;
  }
}
