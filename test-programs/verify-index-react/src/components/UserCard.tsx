import { Avatar } from "./Avatar";

export interface User {
  id: string;
  name: string;
  avatarUrl: string;
}

export function UserCard({ user }: { user: User }) {
  return (
    <div className="user-card">
      <Avatar src={user.avatarUrl} alt={user.name} />
      <span>{user.name}</span>
    </div>
  );
}
