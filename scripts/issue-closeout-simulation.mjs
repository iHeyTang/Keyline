const isPositiveId = (value) => Number.isSafeInteger(value) && value > 0;
const isActorId = (value) => isPositiveId(value) || (typeof value === "string" && value.trim() !== "");

function timestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

function hasNewFeedback(comment, approvedAt) {
  const createdAt = timestamp(comment?.createdAt);
  const updatedAt = timestamp(comment?.updatedAt ?? comment?.createdAt);
  return !Number.isFinite(createdAt) || !Number.isFinite(updatedAt)
    || createdAt > approvedAt || updatedAt > approvedAt;
}

export function createCloseoutSimulation({ actorId, issues, faults = {} }) {
  if (!isActorId(actorId)) throw new TypeError("The simulation requires an actor ID.");

  const remainingFaults = { ...faults };
  const issuesByNumber = new Map();
  const completed = new Map();
  const pending = new Map();
  let nextCommentId = 1;

  for (const issue of structuredClone(issues)) {
    if (issuesByNumber.has(issue.number)) throw new TypeError("Duplicate simulated issue number.");
    if (typeof issue.state === "string") issue.state = issue.state.toUpperCase();
    issue.comments ??= [];
    issuesByNumber.set(issue.number, issue);
  }

  function consumeFault(name) {
    if (!(remainingFaults[name] > 0)) return false;
    remainingFaults[name] -= 1;
    return true;
  }

  function process(candidate) {
    const { number, id, approvedAt, marker, reply } = candidate;
    const steps = [];
    const result = (status, reason) => ({ status, reason, number, steps });

    if (candidate.status !== "ready") return result("skipped", "not-ready");
    if (!isPositiveId(number) || !isPositiveId(id)) return result("skipped", "invalid-identity");
    const approvalTime = timestamp(approvedAt);
    if (!Number.isFinite(approvalTime)) return result("skipped", "invalid-approval");
    if (typeof marker !== "string" || !/^<!--[\s\S]+-->$/.test(marker)
      || typeof reply !== "string" || !reply.includes(marker)) {
      return result("skipped", "invalid-reply");
    }

    steps.push("read-issue");
    const issue = issuesByNumber.get(number);
    if (issue?.id !== id) return result("skipped", "issue-identity-mismatch");
    if (issue.reopenedAt) return result("skipped", "reopened");

    const isReceipt = (comment) => {
      const createdAt = timestamp(comment?.createdAt);
      return comment?.authorId === actorId && isActorId(comment.id)
        && comment.body === reply && createdAt >= approvalTime
        && timestamp(comment.updatedAt ?? comment.createdAt) === createdAt;
    };
    const receipts = issue.comments.filter(isReceipt);
    if (receipts.length > 1) return result("skipped", "multiple-matching-replies");
    const [receipt] = receipts;

    function hasConfirmedClosure(closedIssue, confirmedReply) {
      const completion = completed.get(number);
      return closedIssue.state === "CLOSED" && closedIssue.closedBy === actorId
        && closedIssue.closedReason === "completed" && completion?.approvalTime === approvalTime
        && completion.marker === marker && completion.commentId === confirmedReply?.id;
    }

    if (issue.state === "CLOSED") {
      steps.push("read-closed-issue");
      return hasConfirmedClosure(issue, receipt)
        ? result("already-completed", "confirmed-closure")
        : result("skipped", "unverified-closure");
    }
    if (issue.state !== "OPEN") return result("skipped", "unknown-issue-state");
    if (issue.comments.some((comment) => comment !== receipt && comment.authorId === actorId
        && comment.body?.includes(marker))) return result("skipped", "conflicting-reply");
    if (issue.comments.some((comment) => comment !== receipt && hasNewFeedback(comment, approvalTime))) {
      return result("skipped", "feedback-after-approval");
    }

    if (!receipt) {
      steps.push("post-reply");
      issue.comments.push({
        id: `simulation-comment-${nextCommentId++}`,
        authorId: actorId,
        body: reply,
        createdAt: new Date(approvalTime + 1).toISOString(),
      });
      if (consumeFault("commentResponseLost")) return result("retryable-error", "comment-response-lost");
    }

    steps.push("read-reply");
    const confirmedReply = issue.comments.find(isReceipt);
    if (!confirmedReply || consumeFault("replyReadbackUnavailable")) {
      return result("retryable-error", "reply-readback-failed");
    }

    steps.push("close-issue");
    if (consumeFault("closeBeforeApply")) return result("retryable-error", "close-failed-before-apply");
    issue.state = "CLOSED";
    issue.closedBy = actorId;
    issue.closedReason = "completed";
    completed.set(number, { approvalTime, marker, commentId: confirmedReply.id });
    if (consumeFault("closeResponseLost")) return result("retryable-error", "close-response-lost");

    steps.push("read-closed-issue");
    if (!hasConfirmedClosure(issuesByNumber.get(number), confirmedReply)) {
      return result("retryable-error", "closure-readback-failed");
    }
    return result("closed", "confirmed-closure");
  }

  return {
    run(input) {
      const candidate = { ...input };
      const previous = pending.get(candidate.number) ?? Promise.resolve();
      const execute = () => process(candidate);
      const next = previous.then(execute, execute).finally(() => {
        if (pending.get(candidate.number) === next) pending.delete(candidate.number);
      });
      pending.set(candidate.number, next);
      return next;
    },
    inspect(number) {
      return structuredClone(issuesByNumber.get(number));
    },
  };
}
