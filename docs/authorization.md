# Authorization

## Concepts

A **subject** holds or exercises authority. An **object** is the particular resource or
operation under its control. **Representation** connects a person to a subject.
**Authorization** lets a recipient use a specific object under conditions set by its
provider.

For example, Alice can appoint Bob as her Reader or share one glossary with Bob. As
Reader, Bob may share any of Alice's collections on her behalf. As a recipient, Bob can
use that glossary in his own workflows. He gains no authority to share it further.

### Types of authority

| Type         | Question                                | Example                                                                            |
| ------------ | --------------------------------------- | ---------------------------------------------------------------------------------- |
| Management   | Who decides how a subject operates?     | A Bot manager decides which XMPP rooms the bot joins.                              |
| Information  | Who may read, change or disclose data?  | A collection owner can let a room use a glossary while retaining control of edits. |
| Resource use | Who may consume capacity, and how much? | The Bot allocates models and a daily budget to a room.                             |

These categories guide design. Each module stores the concrete relationship that makes
an operation valid. There is no universal `rights` field or grant table.

**Providing access and choosing to use it are separate decisions.** A share alone cannot
activate a workflow. A binding alone cannot supply access. Management actions such as
joining an XMPP room require the relevant representative directly.

## Current model

### Subjects and representatives

[Identity](../packages/control/identity.ts) identifies each subject by type and bare
JID. An actor's relation is resolved separately for each subject.

| Subject | Relations                                       | Source                                             |
| ------- | ----------------------------------------------- | -------------------------------------------------- |
| User    | Self, Editor, Reader                            | Direct account identity and personal delegations   |
| Room    | Owner, Admin, Member and other MUC affiliations | Live room membership linked to a real JID          |
| Bot     | Owner, Admin                                    | Local `owners` and account-specific administrators |

`isOwner` matches Self or Owner. `canManage` also includes Editor and Admin. The
collection module separately recognizes Reader for reading and sharing. Only Self
appoints personal delegates. Only Bot Owners appoint Bot Admins. Delegation is direct
and carries no room or Bot affiliation.

A room's temporary moderator role conveys no lasting management authority. Missing or
conflicting evidence yields `unknown`. A room event can establish authority only in its
own room. A direct request can establish room authority when the bot can match the user
to a current occupant.

### Objects and authorization

| Object                                                                                | Provider decision                            | Recipient decision                             | Effective use                                                  |
| ------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| [Collection](../packages/agent/knowledge/sharing.ts) owned by a User                  | Self, Editor or Reader shares with a subject | Recipient manager binds to a plugin            | Owner's own account or a current share, plus a binding         |
| [Context](../packages/agent/context.ts) owned by a host Room                          | Host Owner invites a guest Room              | Guest Owner accepts                            | Guest resolves memory through the host                         |
| [Models, tools and decision service](../packages/agent/models.ts) supplied by the Bot | Bot manager allocates resources to a subject | Recipient manager selects resources per plugin | Intersection of current allocation and selection, within quota |

**Room plugins.** The local configuration determines plugin availability at startup.
XMPP accounts cannot change the global list. Room Owners and Admins configure each
enabled plugin through a separate command bound to that room. A Bot manager needs the
same room affiliation as anyone else to change these settings.
[Translation](../plugins/README.md#translate) uses the room's selected resources and
context. [Antispam](../plugins/README.md#antispam) can extend a ban to another room only
when that room accepts the source and independently identifies the target as an ordinary
occupant. Occupant evidence grants no direct account authority.

**Collections.** Only Self and Editor may edit or sync local sources. Receiving a share
permits retrieval through a bound workflow. It gives no source editing or redistribution
authority. Removing a delegate leaves prior shares intact. Revoking a share disables
existing bindings. Sharing again can reactivate them.

**Contexts.** A room's bare JID identifies its own context. A guest can join one host
and cannot host other rooms. Participation applies across plugins. Each plugin has a
separate memory keyed by bot account, plugin, subject type and effective owner JID.
Guests see existing host history. Contributions stay with the host after a guest leaves
or is removed. The departing room resumes its original history. Invitations alone have
no effect on memory.

**Models.** Allocation limits apply across the recipient's plugins. Reducing an
allocation narrows effective selections immediately. Restoring it can reactivate prior
selections. See [quota accounting](operations.md#allocate-and-select-models).

### Stored relationships

[SQLite state](../packages/storage/index.ts) scopes each record to a bot account. A
recipient key pairs the subject type with its bare JID. Collections and model
allocations accept User, Room or Bot recipients. Context participation is Room-only.

| Module    | Provider records                                                    | Recipient records                                                                                               |
| --------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Knowledge | `collectionShares` maps owner JID and collection name to recipients | `collectionBindings` maps plugin and recipient to collection names                                              |
| Context   | `invitations` maps host to pending guests                           | `participation` maps guest to host                                                                              |
| Models    | `modelAllocations` maps recipient to resources and limits           | `modelSelections` maps plugin and recipient to a selection. `modelUsage` tracks daily consumption per recipient |

### Execution

The [host](../packages/core/index.ts) supplies the actor who triggered the event, the
principal whose resources the task uses, and the audience for its result.
[Agent execution](../packages/agent/index.ts) currently requires matching principal and
audience. Direct messages run for the sender. Group messages run for the room.

Suppose Bob speaks in room B, which participates in room A's context.

| Decision                                | Effective subject           |
| --------------------------------------- | --------------------------- |
| Actor                                   | Bob, as evidenced by room B |
| Principal and audience                  | Room B                      |
| Memory owner                            | Room A                      |
| Model allocation and knowledge bindings | Room B                      |

Bob's personal glossary and A's models remain unavailable to B unless separately
provided and selected for B. Shared memory can still carry text derived from restricted
sources. Trusted workflows must keep such text out of shared records. Encrypted replies
also retain the original recipient checks.

## Extending the model

1. Identify the object, its controlling subject and the representative required for each
   operation. Keep subject management separate from transferable use.
2. Define the provider and recipient decisions in the owning module. Specify their
   storage keys, scope and lifetime. Use the existing identity resolver.
3. Check concrete targets at command execution and effective access at resource use.
   Define what survives revocation and whether restoring access revives a previous
   selection.
4. Test both parties independently, including one actor representing multiple subjects,
   a missing recipient decision, revocation during use and restart.
