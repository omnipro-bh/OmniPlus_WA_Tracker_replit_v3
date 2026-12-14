import { Switch, Route, Redirect } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/components/theme-provider";
import { AuthProvider } from "@/lib/auth-context";
import { InboxPresenceProvider } from "@/lib/inbox-presence";
import { InboxNotificationWatcher } from "@/components/inbox-notification-watcher";
import { DashboardLayout } from "@/components/dashboard-layout";
import { ProtectedRoute } from "@/components/protected-route";
import { AdminRoute } from "@/components/admin-route";
import { ChatWidget } from "@/components/chat-widget";
import NotFound from "@/pages/not-found";
import Landing from "@/pages/landing";
import Login from "@/pages/login";
import Signup from "@/pages/signup";
import PrivacyPolicy from "@/pages/privacy-policy";
import TermsConditions from "@/pages/terms-conditions";
import ButtonTerms from "@/pages/button-terms";
import About from "@/pages/about";
import IndustryRoute from "@/pages/industry";
import PublicSharePage from "@/pages/public-share";
import PublicChatPage from "@/pages/public-chat";
import Dashboard from "@/pages/dashboard";
import Channels from "@/pages/channels";
import Inbox from "@/pages/inbox";
import Contacts from "@/pages/contacts";
import Newsletters from "@/pages/newsletters";
import Send from "@/pages/send";
import Templates from "@/pages/templates";
import MetaTemplates from "@/pages/meta-templates";
import Workflows from "@/pages/workflows";
import AIStudio from "@/pages/ai-studio";
import CaptureList from "@/pages/capture-list";
import BookingScheduler from "@/pages/booking-scheduler";
import BookingCalendar from "@/pages/booking-calendar";
import Phonebooks from "@/pages/phonebooks";
import PhonebookDetail from "@/pages/phonebook-detail";
import Subscribers from "@/pages/subscribers";
import Outbox from "@/pages/outbox";
import Logs from "@/pages/logs";
import BulkLogs from "@/pages/bulk-logs";
import LabelLogs from "@/pages/label-logs";
import Pricing from "@/pages/pricing";
import Admin from "@/pages/admin";
import AdminBalances from "@/pages/admin-balances";
import WHAPISettings from "@/pages/whapi-settings";
import CoexistenceSettings from "@/pages/admin-waia-settings";
import Settings from "@/pages/settings";
import SettingsTeam from "@/pages/settings-team";
import SafetyMeter from "@/pages/safety-meter";

function Router() {
  return (
    <Switch>
      {/* Public routes */}
      <Route path="/" component={Landing} />
      <Route path="/login" component={Login} />
      <Route path="/signup" component={Signup} />
      <Route path="/privacy-policy" component={PrivacyPolicy} />
      <Route path="/terms-conditions" component={TermsConditions} />
      <Route path="/button-terms" component={ButtonTerms} />
      <Route path="/about" component={About} />
      <Route path="/industry/:slug" component={IndustryRoute} />
      <Route path="/share/:token" component={PublicSharePage} />
      <Route path="/chat/:token" component={PublicChatPage} />

      {/* Protected routes */}
      <Route path="/dashboard">
        <DashboardLayout>
          <ProtectedRoute requiredKey="dashboard" blockAgents>
            <Dashboard />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/channels">
        <DashboardLayout>
          <ProtectedRoute requiredKey="channels" blockAgents>
            <Channels />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/inbox">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="inbox">
            <Inbox />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/contacts">
        <DashboardLayout>
          <ProtectedRoute requiredKey="contacts">
            <Contacts />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/newsletters">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="newsletters" blockAgents>
            <Newsletters />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/safety-meter">
        <DashboardLayout>
          <ProtectedRoute requiredKey="safetyMeter" blockAgents>
            <SafetyMeter />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/send">
        <DashboardLayout>
          <ProtectedRoute requiredKey="send">
            <Send />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/templates">
        <DashboardLayout>
          <ProtectedRoute requiredKey="templates">
            <Templates />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/meta-templates">
        <DashboardLayout>
          <ProtectedRoute requiredKey="metaTemplates" blockAgents>
            <MetaTemplates />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/workflows">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="workflows" blockAgents>
            <Workflows />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/ai-studio">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="aiStudio" blockAgents>
            <AIStudio />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/capture-list">
        <DashboardLayout>
          <ProtectedRoute requiredKey="captureList" blockAgents>
            <CaptureList />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/booking-scheduler">
        <Redirect to="/booking-scheduler/departments" />
      </Route>
      <Route path="/booking-scheduler/departments">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="bookingScheduler" blockAgents>
            <BookingScheduler />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/booking-scheduler/bookings">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="bookingScheduler" blockAgents>
            <BookingScheduler />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/booking-scheduler/settings">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="bookingScheduler" blockAgents>
            <BookingScheduler />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/booking-scheduler/calendar">
        <DashboardLayout fullWidth>
          <ProtectedRoute requiredKey="bookingScheduler" blockAgents>
            <BookingCalendar />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/phonebooks">
        <DashboardLayout>
          <ProtectedRoute requiredKey="phonebooks">
            <Phonebooks />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/phonebooks/:id">
        <DashboardLayout>
          <ProtectedRoute requiredKey="phonebooks">
            <PhonebookDetail />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/subscribers">
        <DashboardLayout>
          <ProtectedRoute requiredKey="subscribers" blockAgents>
            <Subscribers />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/outbox">
        <DashboardLayout>
          <ProtectedRoute requiredKey="outbox">
            <Outbox />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/logs">
        <DashboardLayout>
          <ProtectedRoute requiredKey="logs" blockAgents>
            <Logs />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/bulk-logs">
        <DashboardLayout>
          <ProtectedRoute requiredKey="bulkLogs" blockAgents>
            <BulkLogs />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/label-logs">
        <DashboardLayout>
          <ProtectedRoute requiredKey="labelLogs" blockAgents>
            <LabelLogs />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/pricing">
        <DashboardLayout>
          <ProtectedRoute requiredKey="pricing" blockAgents>
            <Pricing />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/admin">
        <DashboardLayout>
          <AdminRoute>
            <Admin />
          </AdminRoute>
        </DashboardLayout>
      </Route>
      <Route path="/admin/balances">
        <DashboardLayout>
          <AdminRoute>
            <AdminBalances />
          </AdminRoute>
        </DashboardLayout>
      </Route>
      <Route path="/admin/whapi-settings">
        <DashboardLayout>
          <AdminRoute>
            <WHAPISettings />
          </AdminRoute>
        </DashboardLayout>
      </Route>
      <Route path="/admin/coexistence-settings">
        <DashboardLayout>
          <AdminRoute>
            <CoexistenceSettings />
          </AdminRoute>
        </DashboardLayout>
      </Route>
      <Route path="/settings">
        <DashboardLayout>
          <ProtectedRoute requiredKey="settings" blockAgents>
            <Settings />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>
      <Route path="/settings/team">
        <DashboardLayout>
          <ProtectedRoute requiredKey="team" blockAgents>
            <SettingsTeam />
          </ProtectedRoute>
        </DashboardLayout>
      </Route>

      {/* Fallback to 404 */}
      <Route component={NotFound} />
    </Switch>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider defaultTheme="dark">
        <TooltipProvider>
          <AuthProvider>
            <InboxPresenceProvider>
              <Router />
              <InboxNotificationWatcher />
              <Toaster />
              <ChatWidget />
            </InboxPresenceProvider>
          </AuthProvider>
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
