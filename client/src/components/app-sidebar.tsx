import {
  Home,
  LayoutDashboard,
  Radio,
  Send,
  Users,
  FileText,
  GitBranch,
  Book,
  Inbox,
  ScrollText,
  CreditCard,
  Settings,
  Shield,
  Wallet,
  User,
  ShieldCheck,
  Database,
  Calendar,
  ChevronDown,
  Tag,
  Sparkles,
  Megaphone,
} from "lucide-react";
import { Link, useLocation } from "wouter";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarHeader,
  SidebarFooter,
  useSidebar,
} from "@/components/ui/sidebar";
import { useAuth } from "@/lib/auth-context";
import { bypassesPageAccess, isAdminConsoleAlwaysVisible } from "@/lib/page-access";
import { useInboxUnreadTotal } from "@/hooks/use-inbox-activity";
import { MessageSquare } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useState, useEffect } from "react";

type NavChild = {
  title: string;
  url: string;
  children?: NavChild[];
};

type NavItem = {
  title: string;
  url: string;
  icon: LucideIcon;
  pageKey?: string;
  children?: NavChild[];
};

export function AppSidebar() {
  const [location, setLocation] = useLocation();
  const { state: sidebarState } = useSidebar();
  const { user } = useAuth();
  // Global across every chat/channel; fed by the single app-level activity poll.
  const unreadTotal = useInboxUnreadTotal();

  const [bookingExpanded, setBookingExpanded] = useState(
    location === "/booking-scheduler" || location.startsWith("/booking-scheduler/"),
  );
  const [bookingsExpanded, setBookingsExpanded] = useState(
    location.startsWith("/booking-scheduler/bookings") || location.startsWith("/booking-scheduler/calendar"),
  );

  useEffect(() => {
    if (location === "/booking-scheduler" || location.startsWith("/booking-scheduler/")) {
      setBookingExpanded(true);
    }
    if (location.startsWith("/booking-scheduler/bookings") || location.startsWith("/booking-scheduler/calendar")) {
      setBookingsExpanded(true);
    }
  }, [location]);

  const allMainItems: NavItem[] = [
    {
      title: "Dashboard",
      url: "/dashboard",
      icon: LayoutDashboard,
      pageKey: "dashboard",
    },
    {
      title: "Channels",
      url: "/channels",
      icon: Radio,
      pageKey: "channels",
    },
    {
      title: "Inbox",
      url: "/inbox",
      icon: MessageSquare,
      pageKey: "inbox",
    },
    {
      // Read-only CRM directory; its own page key so Inbox and Contacts can be
      // granted or denied independently.
      title: "Contacts",
      url: "/contacts",
      icon: Users,
      pageKey: "contacts",
    },
    {
      // WhatsApp Channels (broadcast-only); gated by plans.newsletterAccess.
      title: "Broadcast Channels",
      url: "/newsletters",
      icon: Megaphone,
      pageKey: "newsletters",
    },
    {
      title: "Safety Meter",
      url: "/safety-meter",
      icon: ShieldCheck,
      pageKey: "safetyMeter",
    },
    {
      title: "Send",
      url: "/send",
      icon: Send,
      pageKey: "send",
    },
    {
      title: "Templates",
      url: "/templates",
      icon: FileText,
      pageKey: "templates",
    },
    {
      title: "Meta Templates",
      url: "/meta-templates",
      icon: FileText,
      pageKey: "metaTemplates",
    },
    {
      title: "Workflows",
      url: "/workflows",
      icon: GitBranch,
      pageKey: "workflows",
    },
    {
      title: "AI Studio",
      url: "/ai-studio",
      icon: Sparkles,
      pageKey: "aiStudio",
    },
    {
      title: "Phonebooks",
      url: "/phonebooks",
      icon: Book,
      pageKey: "phonebooks",
    },
    {
      title: "Subscribers",
      url: "/subscribers",
      icon: Users,
      pageKey: "subscribers",
    },
    {
      title: "Outbox",
      url: "/outbox",
      icon: Inbox,
      pageKey: "outbox",
    },
    {
      title: "Workflow Logs",
      url: "/logs",
      icon: ScrollText,
      pageKey: "logs",
    },
    {
      title: "Bulk Logs",
      url: "/bulk-logs",
      icon: FileText,
      pageKey: "bulkLogs",
    },
    {
      title: "Label Logs",
      url: "/label-logs",
      icon: Tag,
      pageKey: "labelLogs",
    },
    {
      title: "Data Capture",
      url: "/capture-list",
      icon: Database,
      pageKey: "captureList",
    },
    {
      title: "Booking Scheduler",
      url: "/booking-scheduler",
      icon: Calendar,
      pageKey: "bookingScheduler",
      children: [
        { title: "Services", url: "/booking-scheduler/departments" },
        {
          title: "Bookings",
          url: "/booking-scheduler/bookings",
          children: [
            { title: "List", url: "/booking-scheduler/bookings" },
            { title: "Calendar", url: "/booking-scheduler/calendar" },
          ],
        },
        { title: "Settings", url: "/booking-scheduler/settings" },
      ],
    },
    {
      title: "Pricing",
      url: "/pricing",
      icon: CreditCard,
      pageKey: "pricing",
    },
    {
      title: "Settings",
      url: "/settings",
      icon: User,
      pageKey: "settings",
    },
  ];

  const effectivePageAccess = (user as any)?.effectivePageAccess || {};
  const isAgent = (user as any)?.isAgent === true;
  // Admins see everything until they have explicit Page Access overrides; once
  // they do, the matrix decides (that is what the admin drawer edits).
  const adminBypass = bypassesPageAccess(user as any);
  const adminConsoleAlwaysVisible = isAdminConsoleAlwaysVisible(user as any);
  
  const labelManagementAllowed = (user as any)?.labelManagementAllowed;

  const canAccessPage = (pageKey?: string) => {
    if (!pageKey) return true;
    return effectivePageAccess[pageKey] === true;
  };

  // Pages that sub-users (agents) are allowed to see — a fixed whitelist.
  const AGENT_ALLOWED_PAGES = new Set([
    "Inbox",
    "Contacts",
    "Send",
    "Templates",
    "Phonebooks",
    "Outbox",
  ]);

  const mainItems = allMainItems.filter(item => {
    if (isAgent) {
      return AGENT_ALLOWED_PAGES.has(item.title);
    }
    // Hide Label Logs when label management is not allowed for this user
    if (item.title === "Label Logs" && !labelManagementAllowed) return false;
    if (adminBypass) return true;
    return canAccessPage(item.pageKey);
  });

  // Owner-only Team management, shown next to Settings.
  if (!isAgent && (adminBypass || canAccessPage("team"))) {
    const teamItem: NavItem = { title: "Team", url: "/settings/team", icon: Users, pageKey: "team" };
    const settingsIndex = mainItems.findIndex((item) => item.title === "Settings");
    if (settingsIndex >= 0) {
      mainItems.splice(settingsIndex + 1, 0, teamItem);
    } else {
      mainItems.push(teamItem);
    }
  }

  const adminItems: NavItem[] = user?.role === "admin" ? [
    {
      title: "Admin",
      url: "/admin",
      icon: Shield,
      pageKey: "admin",
    },
    {
      title: "Balances",
      url: "/admin/balances",
      icon: Wallet,
      pageKey: "balances",
    },
    {
      title: "WHAPI Settings",
      url: "/admin/whapi-settings",
      icon: Settings,
      pageKey: "whapiSettings",
    },
    {
      title: "Coexistence Settings",
      url: "/admin/coexistence-settings",
      icon: Settings,
      pageKey: "coexistenceSettings",
    },
  ].filter(
    (item) =>
      // The Admin console stays reachable so overrides can always be undone.
      (item.pageKey === "admin" && adminConsoleAlwaysVisible) ||
      adminBypass ||
      canAccessPage(item.pageKey),
  ) : [];

  return (
    <Sidebar>
      <SidebarHeader className="border-b border-sidebar-border p-4">
        <div className="flex items-center gap-2">
          <MessageSquare className="h-6 w-6 text-primary" />
          <span className="text-lg font-bold">omniplus</span>
        </div>
        <div className="mt-2 text-xs text-muted-foreground">WA Tracker</div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Main</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {mainItems.map((item) => {
                if (item.children) {
                  const isActive =
                    location === item.url || location.startsWith(item.url + "/");
                  return (
                    <SidebarMenuItem key={item.title}>
                      <SidebarMenuButton
                        isActive={isActive}
                        tooltip={item.title}
                        data-testid={`link-${item.title.toLowerCase()}`}
                        onClick={() => {
                          if (sidebarState === "collapsed") {
                            setLocation(item.children?.[0]?.url ?? item.url);
                          } else {
                            setBookingExpanded((v) => !v);
                          }
                        }}
                      >
                        <item.icon className="h-4 w-4" />
                        <span>{item.title}</span>
                        <ChevronDown
                          className={`ml-auto h-4 w-4 shrink-0 transition-transform group-data-[collapsible=icon]:hidden ${
                            bookingExpanded ? "rotate-180" : ""
                          }`}
                        />
                      </SidebarMenuButton>
                      {bookingExpanded && (
                        <SidebarMenuSub>
                          {item.children.map((child) => {
                            if (child.children) {
                              const childActive =
                                location === child.url ||
                                location.startsWith(child.url + "/") ||
                                (child.children?.some(
                                  (gc) => location === gc.url || location.startsWith(gc.url + "/"),
                                ) ?? false);
                              return (
                                <SidebarMenuSubItem key={child.url}>
                                  <SidebarMenuSubButton
                                    isActive={childActive}
                                    data-testid={`link-booking-scheduler-${child.title.toLowerCase()}`}
                                    onClick={() => setBookingsExpanded((v) => !v)}
                                  >
                                    <span>{child.title}</span>
                                    <ChevronDown
                                      className={`ml-auto h-4 w-4 shrink-0 transition-transform group-data-[collapsible=icon]:hidden ${
                                        bookingsExpanded ? "rotate-180" : ""
                                      }`}
                                    />
                                  </SidebarMenuSubButton>
                                  {bookingsExpanded && (
                                    <SidebarMenuSub>
                                      {child.children.map((gc) => (
                                        <SidebarMenuSubItem key={gc.url}>
                                          <SidebarMenuSubButton
                                            asChild
                                            isActive={location === gc.url}
                                            data-testid={`link-booking-scheduler-${child.title.toLowerCase()}-${gc.title.toLowerCase()}`}
                                          >
                                            <Link href={gc.url}>
                                              <span>{gc.title}</span>
                                            </Link>
                                          </SidebarMenuSubButton>
                                        </SidebarMenuSubItem>
                                      ))}
                                    </SidebarMenuSub>
                                  )}
                                </SidebarMenuSubItem>
                              );
                            }
                            return (
                              <SidebarMenuSubItem key={child.url}>
                                <SidebarMenuSubButton
                                  asChild
                                  isActive={location === child.url}
                                  data-testid={`link-booking-scheduler-${child.title.toLowerCase()}`}
                                >
                                  <Link href={child.url}>
                                    <span>{child.title}</span>
                                  </Link>
                                </SidebarMenuSubButton>
                              </SidebarMenuSubItem>
                            );
                          })}
                        </SidebarMenuSub>
                      )}
                    </SidebarMenuItem>
                  );
                }
                return (
                  <SidebarMenuItem key={item.title}>
                    <SidebarMenuButton
                      asChild
                      isActive={location === item.url}
                      data-testid={`link-${item.title.toLowerCase()}`}
                    >
                      <Link href={item.url}>
                        <item.icon className="h-4 w-4" />
                        <span>{item.title}</span>
                        {item.title === "Inbox" && unreadTotal > 0 && (
                          <span
                            className="ml-auto flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-green-500 px-1.5 text-[10px] font-semibold text-white"
                            data-testid="badge-inbox-unread"
                            aria-label={`${unreadTotal} unread messages`}
                          >
                            {unreadTotal > 99 ? "99+" : unreadTotal}
                          </span>
                        )}
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {adminItems.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>Administration</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {adminItems.map((item) => (
                  <SidebarMenuItem key={item.title}>
                    <SidebarMenuButton
                      asChild
                      isActive={location === item.url}
                      data-testid={`link-${item.title.toLowerCase()}`}
                    >
                      <Link href={item.url}>
                        <item.icon className="h-4 w-4" />
                        <span>{item.title}</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter className="border-t border-sidebar-border p-4">
        <div className="text-xs text-muted-foreground">
          {user?.name || "User"}
        </div>
        <div className="text-xs text-muted-foreground">{user?.email}</div>
      </SidebarFooter>
    </Sidebar>
  );
}
