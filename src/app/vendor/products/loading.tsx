import { Skeleton } from '@/components/ui/primitives';

export default function VendorLoading() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-10 w-full max-w-md rounded-none" />
      <Skeleton className="h-96 rounded-card" />
    </div>
  );
}
