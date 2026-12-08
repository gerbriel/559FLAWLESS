import type { NotificationCategory } from '@/types/database'

/**
 * The kinds of notification a staff member can turn on or off (098).
 *
 * The database decides which kind a notification is (notification_category()
 * in 098) and whether it is sent (the same migration's trigger). This list is
 * the words for each kind and the default the database applies when a person
 * has not chosen. Keep `defaultOn` in step with
 * notification_default_enabled(): off for low stock and stock changes (099), on for
 * everything else.
 */
export type NotificationCategoryInfo = {
  id: NotificationCategory
  label: string
  description: string
  example: string
  defaultOn: boolean
}

export const NOTIFICATION_CATEGORIES: readonly NotificationCategoryInfo[] = [
  {
    id: 'bookings',
    label: 'Bookings',
    description: 'New bookings, changes, cancellations and bookings waiting for approval.',
    example: 'New booking: Ana R.',
    defaultOn: true,
  },
  {
    id: 'messages',
    label: 'Messages',
    description: 'A client writes in or replies to a conversation.',
    example: 'Ana R. sent a message',
    defaultOn: true,
  },
  {
    id: 'payments',
    label: 'Payments',
    description: 'Card payments to record at the till and membership cards that were declined.',
    example: 'Card payment to record',
    defaultOn: true,
  },
  {
    id: 'forms',
    label: 'Forms and intake',
    description: 'An intake form came back with something to look at before the visit.',
    example: 'Intake needs review, 2 flags',
    defaultOn: true,
  },
  {
    id: 'team',
    label: 'Time clock and licences',
    description: 'Clock in and clock out reminders, and licences that are about to expire.',
    example: 'You have not clocked in',
    defaultOn: true,
  },
  {
    id: 'stock_changes',
    label: 'Stock changes',
    description: 'Someone adjusted stock, saved a count or checked in a delivery.',
    example: 'Stock count saved by Mona',
    defaultOn: false,
  },
  {
    id: 'low_stock',
    label: 'Low stock',
    description:
      'A product drops to its reorder point. Off unless you turn it on. The Low stock filter on Inventory always shows the list either way.',
    example: 'Low stock: Toner 120 ml',
    defaultOn: false,
  },
  {
    id: 'other',
    label: 'Everything else',
    description: 'Anything the studio sends that is not one of the kinds above.',
    example: 'A note from the system',
    defaultOn: true,
  },
]
