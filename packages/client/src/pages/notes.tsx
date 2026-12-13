import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useOrpc } from "../lib/api.ts";

/** Example page: one query (`notes.list`) and one mutation (`notes.add`) through oRPC + TanStack Query. */
export function NotesPage() {
  const orpc = useOrpc();
  const queryClient = useQueryClient();
  const notes = useQuery(orpc.notes.list.queryOptions());
  const add = useMutation(
    orpc.notes.add.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.notes.list.key() }),
    }),
  );
  const [text, setText] = useState("");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({ text }, { onSuccess: () => setText("") });
  };

  return (
    <section>
      <h1>Notes</h1>
      <form onSubmit={submit}>
        <input value={text} onChange={(event) => setText(event.target.value)} aria-label="New note" />
        <button type="submit" disabled={add.isPending || !text.trim()}>
          Add
        </button>
      </form>
      {notes.isPending ? <p>Loading…</p> : null}
      {notes.isError ? <p role="alert">Could not load notes.</p> : null}
      <ul>
        {notes.data?.map((note) => (
          <li key={note.id}>{note.text}</li>
        ))}
      </ul>
    </section>
  );
}
