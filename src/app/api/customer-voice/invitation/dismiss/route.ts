import { dismissInvitation } from "../close";

export function POST(req: Request) {
  return dismissInvitation(req);
}
