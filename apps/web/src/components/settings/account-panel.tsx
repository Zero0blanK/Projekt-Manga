'use client';

import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  registerBodySchema,
  loginBodySchema,
  type RegisterBody,
  type LoginBody,
} from '@projekt-manga/schemas';
import { ApiError, updateProfile } from '@projekt-manga/api-client';
import { useSetting } from '@/lib/app-store';
import { useMangaLibrary } from '@/lib/library-store';
import { queryClient, queryKeys } from '@/lib/query-client';
import { useCurrentUser, sessionActions } from '@/lib/session-resource';
import { AyaAvatar } from '@/components/floating-nav';
import { Panel, Field, Group, TextInput, ActionButton } from '@/components/settings/field-controls';
import { Cloud, HardDrive, LogOut, ShieldCheck } from 'lucide-react';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input, PasswordInput } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from '@/hooks/use-toast';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function RegisterForm({ onSuccess }: { onSuccess: () => void }) {
  const form = useForm<RegisterBody>({
    resolver: zodResolver(registerBodySchema),
    defaultValues: { email: '', password: '', display_name: '' },
  });

  const onSubmit = form.handleSubmit(async (values) => {
    try {
      await sessionActions.register({
        email: values.email,
        password: values.password,
        display_name: values.display_name || undefined,
      });
      toast({ description: "Account created — you're signed in." });
      onSuccess();
    } catch (error) {
      form.setError('root', { message: errorMessage(error, "Couldn't create the account.") });
    }
  });

  return (
    <Form {...form}>
      <form onSubmit={onSubmit} className="max-w-md space-y-3.5">
        <FormField
          control={form.control}
          name="email"
          render={({ field }) => (
            <FormItem>
              <FormLabel className="text-xs font-medium text-foreground">Email</FormLabel>
              <FormControl>
                <Input
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  className="h-9 text-sm"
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
              <FormLabel className="text-xs font-medium text-foreground">Password</FormLabel>
              <FormControl>
                <PasswordInput
                  autoComplete="new-password"
                  placeholder="At least 8 characters"
                  className="h-9 text-sm"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="display_name"
          render={({ field }) => (
            <FormItem>
              <FormLabel className="text-xs font-medium text-foreground">
                Display name (optional)
              </FormLabel>
              <FormControl>
                <Input placeholder="How your profile appears" className="h-9 text-sm" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        {form.formState.errors.root && (
          <p role="alert" className="text-xs font-medium text-destructive">
            {form.formState.errors.root.message}
          </p>
        )}
        <div className="pt-1">
          <Button type="submit" size="sm" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? 'Creating…' : 'Create account'}
          </Button>
        </div>
      </form>
    </Form>
  );
}

function LoginForm({ onSuccess }: { onSuccess: () => void }) {
  const form = useForm<LoginBody>({
    resolver: zodResolver(loginBodySchema),
    defaultValues: { email: '', password: '' },
  });

  const onSubmit = form.handleSubmit(async (values) => {
    try {
      await sessionActions.login(values);
      toast({ description: 'Signed in.' });
      onSuccess();
    } catch (error) {
      form.setError('root', { message: errorMessage(error, "Couldn't sign in.") });
    }
  });

  return (
    <Form {...form}>
      <form onSubmit={onSubmit} className="max-w-md space-y-3.5">
        <FormField
          control={form.control}
          name="email"
          render={({ field }) => (
            <FormItem>
              <FormLabel className="text-xs font-medium text-foreground">Email</FormLabel>
              <FormControl>
                <Input
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  className="h-9 text-sm"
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
              <FormLabel className="text-xs font-medium text-foreground">Password</FormLabel>
              <FormControl>
                <PasswordInput
                  autoComplete="current-password"
                  placeholder="Your password"
                  className="h-9 text-sm"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        {form.formState.errors.root && (
          <p role="alert" className="text-xs font-medium text-destructive">
            {form.formState.errors.root.message}
          </p>
        )}
        <div className="pt-1">
          <Button type="submit" size="sm" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? 'Signing in…' : 'Sign in'}
          </Button>
        </div>
      </form>
    </Form>
  );
}

/** Signed-out state. The first account on a server claims the existing anonymous
 * library/history (apps/server's auth.service.ts), so the copy below says so. */
function SignedOutAccount() {
  const [mode, setMode] = useState<'register' | 'login'>('register');
  const refresh = () => window.location.reload();

  return (
    <div className="space-y-4 border-t border-border/50 pt-5">
      <div className="space-y-1.5 border-l-2 border-primary/45 pl-3.5 text-xs leading-relaxed text-muted-foreground">
        <p className="font-medium text-foreground">Sync across devices</p>
        <p>
          Creating an account unlocks cross-device sync — your desktop app keeps working fully
          offline against its own local library either way. If this is the first account on this
          server, it takes over your existing library and history.
        </p>
      </div>
      <Tabs
        value={mode}
        onValueChange={(next) => setMode(next as 'register' | 'login')}
        className="space-y-4"
      >
        <TabsList
          aria-label="Create account or sign in"
          className="h-auto rounded-full bg-muted p-1"
        >
          <TabsTrigger
            value="register"
            className="rounded-full px-3.5 py-1.5 text-xs font-medium pointer-coarse:min-h-9 data-[state=active]:bg-primary data-[state=active]:text-primary-foreground"
          >
            Create account
          </TabsTrigger>
          <TabsTrigger
            value="login"
            className="rounded-full px-3.5 py-1.5 text-xs font-medium pointer-coarse:min-h-9 data-[state=active]:bg-primary data-[state=active]:text-primary-foreground"
          >
            Sign in
          </TabsTrigger>
        </TabsList>
        <TabsContent value="register" className="pt-1">
          <RegisterForm onSuccess={refresh} />
        </TabsContent>
        <TabsContent value="login" className="pt-1">
          <LoginForm onSuccess={refresh} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** Account switch controls used by the restore blocker when the session owner changes. */
export function RestoreAccountRecovery() {
  const { user, loading } = useCurrentUser();
  const [signingOut, setSigningOut] = useState(false);

  if (loading) {
    return <p className="mt-4 text-sm text-muted-foreground">Checking the current account…</p>;
  }

  if (!user) {
    return (
      <div className="mt-5 border-t border-border pt-4">
        <p className="mb-3 text-sm font-medium">
          Sign in as the account that started this restore.
        </p>
        <LoginForm onSuccess={() => window.location.reload()} />
      </div>
    );
  }

  return (
    <div className="mt-5 border-t border-border pt-4">
      <p className="text-sm">Current account: {user.email}</p>
      <Button
        type="button"
        className="mt-3"
        disabled={signingOut}
        onClick={() => {
          setSigningOut(true);
          void sessionActions
            .logout()
            .then(() => window.location.reload())
            .catch(() => {
              toast({ description: "Couldn't sign out — try again." });
              setSigningOut(false);
            });
        }}
      >
        {signingOut ? 'Signing out…' : 'Sign out to switch accounts'}
      </Button>
    </div>
  );
}

function SignedInAccount({ email, displayName }: { email: string; displayName: string | null }) {
  const [signingOut, setSigningOut] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [draftName, setDraftName] = useState(displayName ?? '');
  const [savingName, setSavingName] = useState(false);

  useEffect(() => {
    setDraftName(displayName ?? '');
  }, [displayName]);

  const trimmedDraft = draftName.trim();
  const normalizedCurrent = (displayName ?? '').trim();
  const nameDirty = trimmedDraft !== normalizedCurrent;

  const handleSaveDisplayName = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!nameDirty || savingName) return;
    setSavingName(true);
    try {
      const { user } = await updateProfile(trimmedDraft || null);
      queryClient.setQueryData(queryKeys.session, user);
      toast({ description: 'Display name saved.' });
    } catch (error) {
      toast({
        variant: 'destructive',
        description: errorMessage(error, "Couldn't save your display name — try again."),
      });
    } finally {
      setSavingName(false);
    }
  };

  const handleLogout = () => {
    setSigningOut(true);
    sessionActions
      .logout()
      .then(() => {
        toast({ description: 'Signed out.' });
        window.location.reload();
      })
      .catch(() => {
        toast({ description: "Couldn't sign out — try again." });
        setSigningOut(false);
      });
  };

  const handleSignOutOtherDevices = () => {
    setRevoking(true);
    sessionActions
      .signOutOtherDevices()
      .then((revoked) => {
        toast({
          description:
            revoked > 0
              ? `Signed out of ${revoked} other device${revoked === 1 ? '' : 's'}.`
              : 'No other devices were signed in.',
        });
      })
      .catch(() => toast({ description: "Couldn't sign out other devices — try again." }))
      .finally(() => setRevoking(false));
  };

  return (
    <>
      <Group label="Account" />
      <Field label="Email" hint="Used to sign in on other devices">
        <span className="font-mono text-xs text-foreground">{email}</span>
      </Field>
      <Field label="Display name" hint="Synced to your account across devices">
        <form onSubmit={(e) => void handleSaveDisplayName(e)} className="flex items-center gap-2">
          <input
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            aria-label="Display name"
            placeholder="Reader"
            maxLength={100}
            className="w-56 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
          />
          <Button type="submit" size="sm" variant="outline" disabled={!nameDirty || savingName}>
            {savingName ? 'Saving…' : 'Save'}
          </Button>
        </form>
      </Field>

      <Group label="Session & security" />
      <Field label="Other devices" hint="Revokes active sessions on every other signed-in device">
        <ActionButton onClick={handleSignOutOtherDevices} disabled={revoking}>
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
            {revoking ? 'Signing out…' : 'Sign out other devices'}
          </span>
        </ActionButton>
      </Field>
      <Field label="Session" hint="Signs this device out of your account">
        <ActionButton onClick={handleLogout} disabled={signingOut} variant="destructive">
          <span className="inline-flex items-center gap-1.5">
            <LogOut className="h-3.5 w-3.5" aria-hidden />
            {signingOut ? 'Signing out…' : 'Sign out'}
          </span>
        </ActionButton>
      </Field>
    </>
  );
}

export function AccountPanel() {
  const displayName = useSetting('displayName', '') as string;
  const { manga } = useMangaLibrary();
  const { user, loading: userLoading } = useCurrentUser();
  const resolvedName = user
    ? user.display_name?.trim() || 'Reader'
    : displayName.trim() || 'Reader';

  return (
    <div className="space-y-6">
      <Panel title="Profile" subtitle="Your identity, library count, and account sync">
        <div className="flex flex-wrap items-center gap-4 pb-1">
          <AyaAvatar size={50} className="shrink-0" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="truncate text-lg font-semibold leading-tight text-foreground">
                {resolvedName}
              </div>
              {!userLoading && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    user ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {user ? (
                    <>
                      <Cloud className="h-3 w-3" aria-hidden /> Synced
                    </>
                  ) : (
                    <>
                      <HardDrive className="h-3 w-3" aria-hidden /> Local profile
                    </>
                  )}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              {user?.email && <span className="truncate">{user.email}</span>}
              {user?.email && <span aria-hidden>·</span>}
              <span>
                {manga.length} title{manga.length === 1 ? '' : 's'} in your library
              </span>
            </div>
          </div>
        </div>

        {!userLoading && !user && (
          <Field label="Display name" hint="Shown on this device">
            <TextInput settingKey="displayName" ariaLabel="Display name" placeholder="Reader" />
          </Field>
        )}

        {userLoading ? (
          <div className="space-y-2 py-1">
            <Skeleton className="h-8 w-full rounded-lg" />
            <Skeleton className="h-8 w-2/3 rounded-lg" />
          </div>
        ) : user ? (
          <SignedInAccount email={user.email} displayName={user.display_name} />
        ) : (
          <SignedOutAccount />
        )}
      </Panel>
    </div>
  );
}
