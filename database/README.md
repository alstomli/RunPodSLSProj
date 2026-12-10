# Database

The Supabase project behind the web app (ADR 0001). The local stack and the hosted project are
both built from this folder. The inner folder is called `supabase` because the Supabase CLI
requires that name.

## Running the CLI

This folder has no package manifest. The Supabase CLI (3.x) is a development dependency of the web
app, and `web/package.json` has a `supabase` script that points it here, so run every command from
`../web/` (after `npm install` there) as:

```sh
npm run supabase -- <command>
```

That is `supabase --workdir ../database <command>`. A bare `npx supabase <command>` in `web/`
doesn't find the project. Don't run `npx supabase` in this folder either: npx would fetch whatever
version is latest instead of the one pinned in `web/`.

## The local stack

Needs Docker.

```sh
npm run supabase -- start             # local Supabase in Docker, built from supabase/migrations
npm run supabase -- status            # its URLs and keys
npm run supabase -- migration list    # the migration files next to what the stack has applied
```

One stack serves every checkout and worktree on the machine, because it is found by its
project id, not by its folder; leave it running. `db reset` deletes every User and Image in it and
signs every browser out.

## Adding a migration

```sh
npm run supabase -- migration new <name>   # creates supabase/migrations/<timestamp>_<name>.sql
npm run supabase -- migration up           # applies the files the local stack doesn't have yet
```

Nothing in this repository pushes
migrations to the hosted project; that is the next section, by hand.

## Pushing migrations to the hosted project (Owner)

From `../web/`, with the project created as in the web app's
[deploying steps](../web/README.md#deploying-steps-only-the-owner-can-do):

```sh
npm run supabase -- login
npm run supabase -- db push --remote=<your-project-ref> --dry-run
npm run supabase -- db push --remote=<your-project-ref>
```

Without `--remote`, the Supabase CLI (3.x) pushes to the local stack instead. The dry run lists
the migrations it would apply; the push asks for the database password you chose when you created
the project. Run the push again whenever new files appear in `supabase/migrations/`.
