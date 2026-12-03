import { useState } from "react";
import type { Workspace } from "../../lib/types";
import { noAutoAssist } from "../../lib/inputProps";
import { pickFolder } from "../../lib/newSpace";
import { folderName } from "../../lib/spaces";
import { useWorkspacesStore } from "../../stores/workspaces";
import { Modal } from "../common/Modal";
import { TagsField } from "../common/TagsField";
import { VariablesEditor } from "./VariablesEditor";

interface Props {
  workspace: Workspace | null; // null = create a new space
  onClose: () => void;
}

/**
 * A space: a project's folder, its name, and its tags and variables. Also
 * edits the hosts area, which has no folder (its sessions are ssh, and an ssh
 * session's directory is the server's business).
 */
export function WorkspaceDialog({ workspace, onClose }: Props) {
  const save = useWorkspacesStore((s) => s.save);
  const open = useWorkspacesStore((s) => s.open);
  const [name, setName] = useState(workspace?.name ?? "");
  const [folder, setFolder] = useState(workspace?.folder ?? "");
  const [tags, setTags] = useState<string[]>(workspace?.tags ?? []);
  const hostsArea = workspace?.kind === "hosts";

  const browse = async () => {
    const picked = await pickFolder();
    if (!picked) return;
    setFolder(picked);
    // A new space is named after the folder unless the user named it; an
    // existing one keeps whatever it was, including no name (it follows).
    if (!workspace && !name.trim()) setName(folderName(picked));
  };

  const submit = async () => {
    // Only the hosts area needs a name; a space without one follows its
    // terminal and is called after its folder.
    if (hostsArea && !name.trim()) return;
    const saved = await save({
      id: workspace?.id ?? "",
      name: name.trim(),
      description: workspace?.description ?? "",
      tags,
      icon: workspace?.icon ?? "layout",
      layout: workspace?.layout ?? null,
      kind: workspace?.kind ?? "space",
      folder: hostsArea ? "" : folder.trim(),
      createdAt: workspace?.createdAt ?? "",
      updatedAt: workspace?.updatedAt ?? "",
    });
    if (!workspace) open(saved.id);
    onClose();
  };

  return (
    <Modal
      title={hostsArea ? "Edit hosts area" : workspace ? "Edit space" : "New space"}
      onClose={onClose}
      width={500}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={hostsArea && !name.trim()}>
            Save
          </button>
        </>
      }
    >
      {!hostsArea && (
        <div className="form-row">
          <label htmlFor="space-folder">Folder</label>
          <div className="form-inline">
            <input
              {...noAutoAssist}
              id="space-folder"
              value={folder}
              placeholder="Optional: the project this space is for"
              onChange={(e) => setFolder(e.target.value)}
              style={{ flex: 1 }}
            />
            <button className="btn" onClick={browse}>
              Browse…
            </button>
          </div>
          <span className="hint">
            Local terminals in this space start here, and its git branch is shown
            next to it.
          </span>
        </div>
      )}
      <div className="form-row">
        <label htmlFor="space-name">{hostsArea ? "Name *" : "Name"}</label>
        <input
          {...noAutoAssist}
          id="space-name"
          value={name}
          placeholder={hostsArea ? undefined : "Empty: named after its folder, and follows its terminal"}
          onChange={(e) => setName(e.target.value)}
          autoFocus={!!workspace}
        />
      </div>
      <div className="form-row">
        <label>Tags</label>
        <TagsField
          colored
          value={tags}
          onChange={setTags}
          placeholder="Pick a tag, or type a new one"
        />
      </div>
      {workspace && (
        <div className="form-row">
          <label>{hostsArea ? "Variables" : "Space variables"}</label>
          <VariablesEditor scope="workspace" ownerId={workspace.id} />
        </div>
      )}
    </Modal>
  );
}
