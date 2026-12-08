import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { signInAction } from './actions';

// Primary gradient pill — the hero's request-access anchor reuses this so both CTAs match.
export const primaryPillClasses =
  'rounded-full font-semibold bg-gradient-to-r from-[#8b5cf6] to-[#6366f1] text-white shadow-[0_8px_30px_-10px_#8b5cf6] hover:opacity-90';

export function SignInButton({
  label,
  variant = 'solid',
  className,
}: {
  label: string;
  variant?: 'solid' | 'ghost';
  className?: string;
}) {
  return (
    <form action={signInAction}>
      <Button
        type="submit"
        size="lg"
        className={cn(
          'rounded-full font-semibold',
          variant === 'solid'
            ? primaryPillClasses
            : 'border border-[#4a3f73] bg-transparent text-[#d9d4ec] hover:bg-white/5',
          className,
        )}
      >
        {label}
      </Button>
    </form>
  );
}
