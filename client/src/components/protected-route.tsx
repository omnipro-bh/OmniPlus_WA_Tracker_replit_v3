import { useAuth } from "@/lib/auth-context";
import { useLocation } from "wouter";
import { useEffect } from "react";
import { useToast } from "@/hooks/use-toast";
import { bypassesPageAccess } from "@/lib/page-access";

interface ProtectedRouteProps {
  children: React.ReactNode;
  requiredKey: string;
  fallbackPath?: string;
  /** Agents (sub-users) are redirected away from this page. */
  blockAgents?: boolean;
}

function LoadingScreen() {
  return (
    <div className="flex items-center justify-center h-screen">
      <div className="text-center">
        <div className="text-lg">Loading...</div>
      </div>
    </div>
  );
}

export function ProtectedRoute({
  children,
  requiredKey,
  fallbackPath = "/pricing",
  blockAgents = false,
}: ProtectedRouteProps) {
  const { user, isLoading } = useAuth();
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  const isAgent = (user as any)?.isAgent === true;
  // Admins keep full access until they have explicit Page Access overrides.
  const adminBypass = bypassesPageAccess(user as any);

  useEffect(() => {
    if (isLoading) return;

    if (!user) {
      setLocation("/login");
      return;
    }

    // Sub-users (agents) cannot reach owner-only pages such as Settings/Channels.
    if (blockAgents && isAgent) {
      setLocation("/inbox");
      return;
    }

    if (adminBypass) {
      return;
    }

    const effectivePageAccess = (user as any)?.effectivePageAccess || {};

    if (!effectivePageAccess[requiredKey]) {
      const accessiblePages = Object.entries(effectivePageAccess)
        .filter(([, value]) => value === true)
        .map(([key]) => key);

      const pageMap: Record<string, string> = {
        dashboard: "/dashboard",
        channels: "/channels",
        inbox: "/inbox",
        contacts: "/contacts",
        newsletters: "/newsletters",
        safetyMeter: "/safety-meter",
        send: "/send",
        templates: "/templates",
        metaTemplates: "/meta-templates",
        workflows: "/workflows",
        aiStudio: "/ai-studio",
        phonebooks: "/phonebooks",
        subscribers: "/subscribers",
        outbox: "/outbox",
        logs: "/logs",
        bulkLogs: "/bulk-logs",
        captureList: "/capture-list",
        bookingScheduler: "/booking-scheduler",
        pricing: "/pricing",
        settings: "/settings",
      };

      // Find first accessible page, default to dashboard if nothing is accessible
      const firstAccessiblePage = accessiblePages.length > 0
        ? pageMap[accessiblePages[0]] || "/dashboard"
        : "/dashboard";

      toast({
        title: "Access Denied",
        description: "You don't have permission to access this page. Please upgrade your plan.",
        variant: "destructive",
      });
      setLocation(firstAccessiblePage);
    }
  }, [user, isLoading, requiredKey, fallbackPath, setLocation, toast, blockAgents, isAgent, adminBypass]);

  if (isLoading) {
    return <LoadingScreen />;
  }

  if (!user) {
    return null;
  }

  if (blockAgents && isAgent) {
    return null;
  }

  // Admins keep full access until they have explicit Page Access overrides.
  if (!adminBypass) {
    const effectivePageAccess = (user as any)?.effectivePageAccess || {};
    if (!effectivePageAccess[requiredKey]) {
      return null;
    }
  }

  return <>{children}</>;
}

interface OwnerRouteProps {
  children: React.ReactNode;
  fallbackPath?: string;
}

/**
 * Owner-only page. Agents (sub-users) are redirected to their inbox; plan
 * gating is handled inside the page itself (upgrade prompt).
 */
export function OwnerRoute({ children, fallbackPath = "/inbox" }: OwnerRouteProps) {
  const { user, isLoading } = useAuth();
  const [, setLocation] = useLocation();

  const isAgent = (user as any)?.isAgent === true;

  useEffect(() => {
    if (isLoading) return;
    if (!user) {
      setLocation("/login");
      return;
    }
    if (isAgent) {
      setLocation(fallbackPath);
    }
  }, [user, isLoading, isAgent, fallbackPath, setLocation]);

  if (isLoading) {
    return <LoadingScreen />;
  }

  if (!user || isAgent) {
    return null;
  }

  return <>{children}</>;
}
