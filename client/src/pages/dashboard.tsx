import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Send, AlertTriangle, MessageSquare, Bot, User, Users, Clock, CheckCircle2, XCircle, Inbox } from "lucide-react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import type { Job, Channel } from "@shared/schema";
import { StatusBadge } from "@/components/status-badge";
import { formatDistanceToNow } from "date-fns";
import { useEffectiveUser } from "@/hooks/use-effective-user";

interface DashboardStats {
  messagesToday: number;
  activeChats: number;
  unassignedChats: number;
  avgResponseTime: number;
  chatbotHandled: number;
  agentHandled: number;
  deliveriesToday: number;
  failedToday: number;
}

const EMPTY_STATS: DashboardStats = {
  messagesToday: 0,
  activeChats: 0,
  unassignedChats: 0,
  avgResponseTime: 0,
  chatbotHandled: 0,
  agentHandled: 0,
  deliveriesToday: 0,
  failedToday: 0,
};

function formatResponseTime(seconds: number): string {
  if (!seconds || seconds <= 0) return "—";
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function StatCard({
  title,
  value,
  hint,
  icon,
  tone = "default",
  testId,
}: {
  title: string;
  value: ReactNode;
  hint?: string;
  icon: ReactNode;
  tone?: "default" | "success" | "error";
  testId?: string;
}) {
  const valueClass = tone === "success" ? "text-success" : tone === "error" ? "text-error" : "";
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        {icon}
      </CardHeader>
      <CardContent>
        <div className={`text-3xl font-bold ${valueClass}`} data-testid={testId}>
          {value}
        </div>
        {hint ? <p className="text-xs text-muted-foreground mt-1">{hint}</p> : null}
      </CardContent>
    </Card>
  );
}

function channelHealth(channel: Channel): { dot: string; label: string } {
  const blocked = (channel as any).sendBlocked === true;
  if (channel.status === "PAUSED" || blocked) {
    return { dot: "bg-error", label: blocked ? "Blocked" : "Paused" };
  }
  if (channel.status === "ACTIVE" && channel.authStatus === "AUTHORIZED") {
    return { dot: "bg-success", label: "Connected" };
  }
  return { dot: "bg-warning", label: "Pending" };
}

export default function Dashboard() {
  const { user } = useEffectiveUser();
  const inboxAccess = !!user?.inboxAccess;

  const { data: stats } = useQuery<DashboardStats>({
    queryKey: ["/api/dashboard/stats"],
    enabled: !!user,
  });

  const { data: channels = [] } = useQuery<Channel[]>({
    queryKey: ["/api/channels"],
    enabled: !!user,
  });

  const { data: recentJobs = [] } = useQuery<Job[]>({
    queryKey: ["/api/jobs"],
    enabled: !!user,
  });

  const s = stats ?? EMPTY_STATS;

  const hasActivePlan = user?.currentSubscription?.status === "ACTIVE";
  // User is expired only if status is "expired" AND they have no days remaining
  // This handles the case where admin adds days to an expired account
  const isExpired = user?.status === "expired" && (user?.daysBalance ?? 0) <= 0;

  return (
    <div className="space-y-8">
      {/* Banner for no active plan */}
      {!hasActivePlan && (
        <div
          className="rounded-lg border-l-4 border-warning bg-warning/10 px-6 py-4"
          data-testid="banner-no-plan"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-warning mt-0.5" />
            <div className="flex-1">
              <h3 className="font-semibold text-warning">No Active Plan</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Please subscribe to a plan to activate your account and start adding channels.
              </p>
              <Link href="/pricing">
                <Button className="mt-3" size="sm" data-testid="button-view-pricing">
                  View Pricing Plans
                </Button>
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Expired/Low Balance Banner */}
      {isExpired && (
        <div
          className="rounded-lg border-l-4 border-error bg-error/10 px-6 py-4"
          data-testid="banner-expired"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-error mt-0.5" />
            <div className="flex-1">
              <h3 className="font-semibold text-error">Account Expired</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Your days balance has run out. All channels have been paused. Please contact admin
                to add more days or upgrade your plan.
              </p>
              <Link href="/pricing">
                <Button variant="destructive" className="mt-3" size="sm">
                  Renew Subscription
                </Button>
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Today's KPIs */}
      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title="Messages Today"
          value={s.messagesToday}
          hint={inboxAccess ? "Inbound + outbound" : undefined}
          icon={<MessageSquare className="h-4 w-4 text-muted-foreground" />}
          testId="text-messages-today"
        />
        {inboxAccess ? (
          <>
            <StatCard
              title="Active Chats"
              value={s.activeChats}
              hint="Open conversations"
              icon={<Inbox className="h-4 w-4 text-muted-foreground" />}
              testId="text-active-chats"
            />
            <StatCard
              title="Unassigned Chats"
              value={s.unassignedChats}
              hint="Awaiting an agent"
              icon={<Users className="h-4 w-4 text-muted-foreground" />}
              testId="text-unassigned-chats"
            />
            <StatCard
              title="Avg Response Time"
              value={formatResponseTime(s.avgResponseTime)}
              hint="First reply today"
              icon={<Clock className="h-4 w-4 text-muted-foreground" />}
              testId="text-avg-response-time"
            />
          </>
        ) : (
          <>
            <StatCard
              title="Chatbot Conversations"
              value={s.chatbotHandled}
              hint="Handled by chatbot"
              icon={<Bot className="h-4 w-4 text-muted-foreground" />}
              testId="text-chatbot-conversations"
            />
            <StatCard
              title="Deliveries"
              value={s.deliveriesToday}
              icon={<CheckCircle2 className="h-4 w-4 text-muted-foreground" />}
              tone="success"
              testId="text-deliveries-today"
            />
            <StatCard
              title="Failed"
              value={s.failedToday}
              icon={<XCircle className="h-4 w-4 text-muted-foreground" />}
              tone="error"
              testId="text-failed-today"
            />
          </>
        )}
      </div>

      {/* AI vs Human (inbox plans only) */}
      {inboxAccess && (
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-4">
          <StatCard
            title="Chatbot Handled"
            value={s.chatbotHandled}
            hint="Bot is handling"
            icon={<Bot className="h-4 w-4 text-muted-foreground" />}
            testId="text-chatbot-handled"
          />
          <StatCard
            title="Agent Handled"
            value={s.agentHandled}
            hint="Assigned to a human"
            icon={<User className="h-4 w-4 text-muted-foreground" />}
            testId="text-agent-handled"
          />
          <StatCard
            title="Deliveries Today"
            value={s.deliveriesToday}
            icon={<CheckCircle2 className="h-4 w-4 text-muted-foreground" />}
            tone="success"
            testId="text-deliveries-today"
          />
          <StatCard
            title="Failed Today"
            value={s.failedToday}
            icon={<XCircle className="h-4 w-4 text-muted-foreground" />}
            tone="error"
            testId="text-failed-today"
          />
        </div>
      )}

      {/* Channel Health */}
      <Card>
        <CardHeader>
          <CardTitle>Channel Health</CardTitle>
          <CardDescription>
            {user?.channelsUsed || 0} / {user?.channelsLimit || 0} channels used
          </CardDescription>
        </CardHeader>
        <CardContent>
          {channels.length === 0 ? (
            <div className="text-center py-8">
              <p className="text-sm text-muted-foreground">No channels yet.</p>
              <Link href="/channels">
                <Button className="mt-4" size="sm" data-testid="button-add-channel">
                  Add a Channel
                </Button>
              </Link>
            </div>
          ) : (
            <ul className="divide-y" data-testid="channel-health-list">
              {channels.map((channel) => {
                const health = channelHealth(channel);
                return (
                  <li
                    key={channel.id}
                    className="flex items-center justify-between gap-3 py-3"
                    data-testid={`channel-health-${channel.id}`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className={`h-2.5 w-2.5 rounded-full shrink-0 ${health.dot}`}
                        aria-label={health.label}
                      />
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{channel.label}</p>
                        <p className="text-xs text-muted-foreground font-mono">{channel.phone}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground">{health.label}</span>
                      <StatusBadge status={channel.status} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Recent Activity */}
      <Card>
        <CardHeader>
          <CardTitle>Recent Activity</CardTitle>
          <CardDescription>Your latest messaging jobs</CardDescription>
        </CardHeader>
        <CardContent>
          {recentJobs.length === 0 ? (
            <div className="text-center py-12">
              <Send className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="text-lg font-medium">No messages sent yet</h3>
              <p className="text-sm text-muted-foreground mt-2">
                Start sending messages to see your activity here
              </p>
              <Link href="/send">
                <Button className="mt-4" data-testid="button-send-first-message">
                  Send First Message
                </Button>
              </Link>
            </div>
          ) : (
            <div className="space-y-4">
              {recentJobs.slice(0, 5).map((job) => (
                <div
                  key={job.id}
                  className="flex items-center justify-between rounded-lg border border-border p-4 hover-elevate"
                  data-testid={`job-${job.id}`}
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm text-muted-foreground">
                        #{job.id}
                      </span>
                      <StatusBadge status={job.status} />
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {formatDistanceToNow(new Date(job.createdAt), { addSuffix: true })}
                    </p>
                  </div>
                  <div className="flex items-center gap-6 text-sm">
                    <div className="text-center">
                      <div className="text-lg font-bold">{job.sent}</div>
                      <div className="text-xs text-muted-foreground">Sent</div>
                    </div>
                    <div className="text-center">
                      <div className="text-lg font-bold">{job.delivered}</div>
                      <div className="text-xs text-muted-foreground">Delivered</div>
                    </div>
                    <div className="text-center">
                      <div className="text-lg font-bold text-error">{job.failed}</div>
                      <div className="text-xs text-muted-foreground">Failed</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
