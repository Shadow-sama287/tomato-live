import bcrypt from 'bcryptjs';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';

export const DEMO_PASSWORD = 'password123';

export async function seedInitialData(
  db: IDatabaseRepository,
  locationStore: ILocationStore
): Promise<void> {
  const existingUsers = await db.countUsers();
  if (existingUsers > 0) {
    // Re-hydrate demo riders into location store so they start online
    const riders = await db.listUsersByRole('rider');
    const now = Date.now();
    for (const r of riders) {
      if (r.lat !== null && r.lng !== null && r.id.startsWith('rider-demo-')) {
        await locationStore.upsertLocation(r.id, r.lat, r.lng, 90, 18, now);
      }
    }
    return;
  }

  const hash = await bcrypt.hash(DEMO_PASSWORD, 8);
  const now = Date.now();

  const seedUsers = [
    {
      id: 'admin-demo-1',
      email: 'admin@tomato.live',
      name: 'Ops Commander',
      role: 'admin' as const,
      lat: 12.9716,
      lng: 77.5946,
      capacity: 0,
    },
    {
      id: 'customer-demo-1',
      email: 'customer@tomato.live',
      name: 'Ananya Sharma',
      role: 'customer' as const,
      lat: 12.9784,
      lng: 77.6408,
      capacity: 0,
    },
    {
      id: 'restaurant-demo-1',
      email: 'restaurant@tomato.live',
      name: 'Indiranagar Spice House',
      role: 'restaurant' as const,
      lat: 12.9719,
      lng: 77.6412,
      capacity: 0,
    },
    {
      id: 'restaurant-demo-2',
      email: 'koramangala@tomato.live',
      name: 'Koramangala Wok & Grill',
      role: 'restaurant' as const,
      lat: 12.9352,
      lng: 77.6245,
      capacity: 0,
    },
    {
      id: 'restaurant-demo-3',
      email: 'mgroad@tomato.live',
      name: 'Church Street Bistro',
      role: 'restaurant' as const,
      lat: 12.9756,
      lng: 77.6066,
      capacity: 0,
    },
    {
      id: 'rider-demo-1',
      email: 'rider@tomato.live',
      name: 'Rohan Verma',
      role: 'rider' as const,
      lat: 12.9702,
      lng: 77.6388,
      capacity: 2,
    },
    {
      id: 'rider-demo-2',
      email: 'rider2@tomato.live',
      name: 'Karthik Rao',
      role: 'rider' as const,
      lat: 12.9675,
      lng: 77.6291,
      capacity: 2,
    },
    {
      id: 'rider-demo-3',
      email: 'rider3@tomato.live',
      name: 'Meera Nair',
      role: 'rider' as const,
      lat: 12.9401,
      lng: 77.6202,
      capacity: 2,
    },
    {
      id: 'rider-demo-4',
      email: 'rider4@tomato.live',
      name: 'Vikram Singh',
      role: 'rider' as const,
      lat: 12.9792,
      lng: 77.6115,
      capacity: 2,
    },
    {
      id: 'rider-demo-5',
      email: 'rider5@tomato.live',
      name: 'Priya Menon',
      role: 'rider' as const,
      lat: 12.9554,
      lng: 77.6189,
      capacity: 3,
    },
  ];

  for (const u of seedUsers) {
    await db.createUser({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      password_hash: hash,
      lat: u.lat,
      lng: u.lng,
      capacity: u.capacity,
      active_orders: 0,
      created_at: now,
    });
    if (u.role === 'rider') {
      await locationStore.upsertLocation(u.id, u.lat, u.lng, 45, 22, now);
    }
  }
}
