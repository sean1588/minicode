import { useRef } from "react";

import { useAuth } from "../context/AuthContext";
import { useFetch } from "../hooks/useFetch";
import { TextInput } from "../components/TextInput";
import { UserCard, type User } from "../components/UserCard";
import { LegacyPanel } from "../legacy/LegacyPanel";

export function ProfilePage() {
  const { user } = useAuth();
  const { data: friends, loading } = useFetch<User[]>("/api/friends");
  const searchRef = useRef<HTMLInputElement>(null);

  if (!user) return <p>Signed out.</p>;
  return (
    <section>
      <h1>{user.name}</h1>
      <TextInput ref={searchRef} label="Search friends" />
      {loading ? <p>Loading…</p> : friends?.map((f) => <UserCard key={f.id} user={f} />)}
      <LegacyPanel />
    </section>
  );
}
