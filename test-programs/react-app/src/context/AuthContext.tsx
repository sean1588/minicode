import { createContext, useContext, useState, type ReactNode } from "react";

export interface AuthState {
  user: { name: string; avatarUrl: string } | null;
  signOut: () => void;
}

export const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthState["user"]>({ name: "Ada", avatarUrl: "/ada.png" });
  return (
    <AuthContext.Provider value={{ user, signOut: () => setUser(null) }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("useAuth must be used inside <AuthProvider>");
  return auth;
}
