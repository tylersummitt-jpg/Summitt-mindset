import { declineInvitation } from "../close";

export function POST(req: Request) {
  return declineInvitation(req);
}
