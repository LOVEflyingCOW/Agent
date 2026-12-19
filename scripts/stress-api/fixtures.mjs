export function workspaceState() {
  const conversations = Array.from({ length: 40 }, (_, conversationIndex) => ({
    id: `conversation-${conversationIndex}`,
    title: `Capacity conversation ${conversationIndex}`,
    projectId: `project-${conversationIndex % 5}`,
    createdAt: "09:00",
    updatedAt: "10:00",
    messages: Array.from({ length: 8 }, (_, messageIndex) => ({
      id: `message-${conversationIndex}-${messageIndex}`,
      role: messageIndex % 2 === 0 ? "user" : "assistant",
      content: `Capacity fixture ${conversationIndex}/${messageIndex}. ${"The workspace snapshot exercises JSON decoding and response serialization. ".repeat(3)}`,
    })),
    tasks: [],
  }));
  return {
    schemaVersion: 1,
    conversations,
    activeConversationId: "conversation-0",
    agents: [],
    workflows: [],
    projects: Array.from({ length: 5 }, (_, index) => ({
      id: `project-${index}`,
      name: `Capacity project ${index}`,
    })),
    library: [],
    settings: {
      memory: true,
      citations: true,
      requireApproval: true,
      allowNetwork: false,
    },
  };
}
