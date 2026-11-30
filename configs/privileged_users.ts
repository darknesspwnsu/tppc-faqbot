// Server IDs contain separate user and role allowlists. Either match grants
// privileged access in that server. Keep Discord IDs quoted and add names as
// comments; comments do not affect permissions. Restart the bot after editing.
type PrivilegedAccess = Record<string, { users: string[]; roles: string[] }>;

export default {
  "329934860388925442": { // TPPC server
    users: [
      "855412889308233780", // .dkns
      "1458047345949282357", // .test123123123.
    ],
    roles: [
      "1130077628351664188", // Community engagement
      "333985393764466714", // Moderator
      "329935200983318528", // Administrator
    ],
  },
} satisfies PrivilegedAccess;
