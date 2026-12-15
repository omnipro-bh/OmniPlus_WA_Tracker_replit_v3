import { useState } from "react";
import { useLocation } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { MessageSquare, Loader2 } from "lucide-react";
import { Link } from "wouter";

const loginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  // Opt-in longer session: the server turns this into a 30-day cookie (1 day
  // when unchecked) and carries the same flag in the JWT.
  rememberMe: z.boolean(),
});

type LoginForm = z.infer<typeof loginSchema>;

export default function Login() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  // Fetch auth settings to determine if signup should be shown
  const { data: authSettings } = useQuery<{ enableSignin: boolean; enableSignup: boolean }>({
    queryKey: ["/api/settings/auth"],
  });

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      email: "",
      password: "",
      rememberMe: false,
    },
  });

  const loginMutation = useMutation({
    mutationFn: async (data: LoginForm) => {
      return await apiRequest("POST", "/api/auth/login", data);
    },
    onSuccess: async () => {
      toast({
        title: "Welcome back!",
        description: "You've successfully logged in.",
      });
      
      // Refetch auth state and wait for completion before redirecting
      await queryClient.refetchQueries({ queryKey: ["/api/me"] });
      
      // Navigate to dashboard after auth state is updated
      setLocation("/dashboard");
    },
    onError: (error: any) => {
      // Check if account is suspended (apiRequest surfaces server errors via error.error)
      const errorText = error.error || error.message || "";
      const errorMessage = error.message || errorText || "An error occurred";
      
      if (errorText.includes("Account suspended") || errorText.includes("suspended")) {
        toast({
          title: "Account Suspended",
          description: errorMessage,
          variant: "destructive",
        });
      } else {
        toast({
          title: "Login failed",
          description: errorMessage || "Invalid email or password",
          variant: "destructive",
        });
      }
    },
  });

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-4">
          <div className="flex items-center justify-center gap-2">
            <MessageSquare className="h-8 w-8 text-primary" />
            <span className="text-2xl font-bold">omniplus</span>
          </div>
          <div className="space-y-2 text-center">
            <CardTitle className="text-2xl">Welcome Back</CardTitle>
            <CardDescription>Sign in to your account to continue</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <Form {...form}>
            <form onSubmit={form.handleSubmit((data) => loginMutation.mutate(data))} className="space-y-4">
              <FormField
                control={form.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Email</FormLabel>
                    <FormControl>
                      <Input
                        type="email"
                        placeholder="you@example.com"
                        data-testid="input-email"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Password</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        placeholder="••••••••"
                        data-testid="input-password"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="rememberMe"
                render={({ field }) => (
                  <FormItem className="flex flex-row items-center justify-between gap-2 space-y-0">
                    <div className="flex items-center gap-2">
                      <FormControl>
                        <Checkbox
                          checked={field.value === true}
                          onCheckedChange={(checked) => field.onChange(checked === true)}
                          data-testid="checkbox-remember-me"
                        />
                      </FormControl>
                      <FormLabel className="cursor-pointer text-sm font-normal">
                        Remember me
                      </FormLabel>
                    </div>
                    <span className="hidden text-xs text-muted-foreground sm:inline">
                      Stay signed in for 30 days
                    </span>
                  </FormItem>
                )}
              />
              <Button
                type="submit"
                className="w-full"
                disabled={loginMutation.isPending}
                data-testid="button-submit"
              >
                {loginMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Sign In
              </Button>
            </form>
          </Form>

          {(authSettings?.enableSignup ?? true) && (
            <div className="mt-6 text-center text-sm">
              <span className="text-muted-foreground">Don't have an account? </span>
              <Link href="/signup" className="text-primary hover:underline font-medium" data-testid="link-signup">
                Sign up
              </Link>
            </div>
          )}

          <div className={`${(authSettings?.enableSignup ?? true) ? 'mt-4' : 'mt-6'} text-center`}>
            <Link href="/" className="text-sm text-muted-foreground hover:text-foreground" data-testid="link-home">
              ← Back to home
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
