import { memo } from 'react';
import { Handle, Position, NodeProps } from '@xyflow/react';
import { Badge } from '@/components/ui/badge';
import { X, Star, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';

export const CustomWorkflowNode = memo(({ data, selected, id }: NodeProps) => {
  const config = (data.config || {}) as any;
  const buttons = (config.buttons || []) as any[];
  const sections = (config.sections || []) as any[];
  const cards = (config.cards || []) as any[];
  const isEntryNode = (data as any).entryNodeId === id;
  const nodeType = (data.type as string) || '';
  
  // Check if this is an end node (terminal node with no outputs)
  const isEndNode = nodeType.startsWith('message.');
  
  // Check if this is an HTTP Request node (has success and error outputs)
  const isHttpNode = nodeType === 'action.http_request';
  
  // Check if this is a Google Sheets node (has success and error outputs)
  const isSheetsNode = nodeType === 'action.google_sheets';

  // Check if this is an AI Agent node (Phase 1: success and error outputs)
  const isAiNode = nodeType === 'action.ai_agent';

  // Locked AI Agent node: the tenant's AI Studio access was revoked. The node
  // stays in the graph but can no longer be configured (see WorkflowBuilder).
  const isAiLocked = isAiNode && (data as any).aiStudioLocked === true;

  // Handover node — a single success output (hands off to a human).
  const isHandoverNode = nodeType === 'action.handover';
  
  // Check if this is a Condition node (has true and false outputs)
  const isConditionNode = nodeType === 'condition';

  // Phase 4A-1 badges
  const isInputTextNode = nodeType === 'input.text';
  const isSetVariableNode = nodeType === 'setVariable';
  
  // Check if this is a booking node
  const isBookingNode = nodeType.startsWith('booking.');
  
  // For list messages, collect all row IDs from all sections
  const listRowIds: { id: string; title: string; sectionTitle?: string }[] = [];
  if (sections.length > 0) {
    sections.forEach((section: any) => {
      if (section.rows && section.rows.length > 0) {
        section.rows.forEach((row: any) => {
          listRowIds.push({
            id: row.id,
            title: row.title,
            sectionTitle: section.title,
          });
        });
      }
    });
  }
  
  // For carousel, collect all quick reply buttons from all cards
  const carouselQuickReplies: { id: string; title: string; cardIndex: number }[] = [];
  if (cards.length > 0) {
    cards.forEach((card: any, cardIndex: number) => {
      if (card.buttons && card.buttons.length > 0) {
        card.buttons.forEach((button: any) => {
          // Only include quick_reply buttons (not url buttons)
          if (button.type === 'quick_reply') {
            carouselQuickReplies.push({
              id: button.id,
              title: button.title || `Quick Reply ${cardIndex + 1}`,
              cardIndex: cardIndex,
            });
          }
        });
      }
    });
  }
  
  // Determine if this node has multiple outputs
  const hasMultipleOutputs = buttons.length > 0 || sections.length > 0 || carouselQuickReplies.length > 0;
  
  const totalOutputs = buttons.length + listRowIds.length + carouselQuickReplies.length;
  
  // Handle node deletion
  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    // Dispatch custom event that WorkflowBuilder will listen to
    window.dispatchEvent(new CustomEvent('deleteNode', { detail: { nodeId: id } }));
  };
  
  // Handle setting entry node
  const handleSetEntryNode = (e: React.MouseEvent) => {
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('setEntryNode', { detail: { nodeId: id } }));
  };
  
  return (
    <div
      className={`relative px-4 py-3 shadow-md rounded-lg border-2 min-w-[200px] ${
        selected ? 'border-primary' : isEntryNode ? 'border-amber-500' : 'border-border'
      } ${isAiLocked ? 'opacity-90' : ''}`}
      style={{
        backgroundColor: (data.type as string)?.includes('Trigger') 
          ? 'hsl(var(--primary))' 
          : isBookingNode
            ? '#00ACE6' // Cyan blue for booking nodes
            : 'hsl(var(--card))',
        color: (data.type as string)?.includes('Trigger') 
          ? 'hsl(var(--primary-foreground))' 
          : isBookingNode
            ? 'hsl(0 0% 100%)' // White text for booking nodes
            : 'hsl(var(--card-foreground))',
        borderColor: isAiLocked
          ? 'hsl(var(--amber-500))'
          : isBookingNode && selected
            ? '#00C4FF'
            : undefined,
      }}
    >
      {/* Entry node badge - top center */}
      {isEntryNode && (
        <Badge 
          className="absolute -top-2 left-1/2 -translate-x-1/2 bg-amber-500 text-white text-xs px-2 pointer-events-none"
          style={{ zIndex: 1 }}
        >
          Entry
        </Badge>
      )}
      
      {/* End node badge - top center */}
      {isEndNode && (
        <Badge 
          className="absolute -top-2 left-1/2 -translate-x-1/2 bg-destructive text-destructive-foreground text-xs px-2 pointer-events-none"
          style={{ zIndex: 1 }}
        >
          END
        </Badge>
      )}

      {/* Phase 4A-1 type badges - top right (avoids the Entry badge) */}
      {isInputTextNode && (
        <Badge
          className="absolute -top-2 right-2 bg-blue-600 text-white text-[10px] px-1.5 pointer-events-none"
          style={{ zIndex: 1 }}
        >
          INPUT
        </Badge>
      )}
      {isConditionNode && (
        <Badge
          className="absolute -top-2 right-2 bg-violet-600 text-white text-[10px] px-1.5 pointer-events-none"
          style={{ zIndex: 1 }}
        >
          IF
        </Badge>
      )}
      {isSetVariableNode && (
        <Badge
          className="absolute -top-2 right-2 bg-teal-600 text-white text-[10px] px-1.5 pointer-events-none"
          style={{ zIndex: 1 }}
        >
          SET
        </Badge>
      )}
      {isAiNode && !isAiLocked && (
        <Badge
          className="absolute -top-2 right-2 bg-indigo-600 text-white text-[10px] px-1.5 pointer-events-none"
          style={{ zIndex: 1 }}
        >
          AI
        </Badge>
      )}
      {isAiLocked && (
        <Badge
          className="absolute -top-2 right-2 bg-amber-600 text-white text-[10px] px-1.5 pointer-events-none gap-1"
          style={{ zIndex: 1 }}
          data-testid={`badge-ai-locked-${id}`}
        >
          <Lock className="h-2.5 w-2.5" />
          LOCKED
        </Badge>
      )}
      
      {/* Set Entry Node button - top left corner, always visible for non-trigger/end nodes */}
      {!nodeType.includes('Trigger') && !isEndNode && (
        <Button
          size="icon"
          variant="ghost"
          className={`absolute -top-3 -left-3 h-6 w-6 rounded-full shadow-md transition-all ${
            isEntryNode 
              ? 'bg-amber-500 text-white hover:bg-amber-600' 
              : selected 
                ? 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
                : 'bg-secondary/50 text-secondary-foreground/60 hover:bg-secondary hover:text-secondary-foreground'
          }`}
          onClick={handleSetEntryNode}
          data-testid={`button-set-entry-node-${id}`}
          title={isEntryNode ? 'Entry Node (First Message)' : 'Set as Entry Node'}
          style={{ zIndex: 100 }}
        >
          <Star className={`h-3 w-3 ${isEntryNode ? 'fill-current' : ''}`} />
        </Button>
      )}
      
      {/* Delete button - BOTTOM RIGHT CORNER - always visible, no overlap possible */}
      <button
        onClick={handleDelete}
        data-testid={`button-delete-node-${id}`}
        className="flex items-center justify-center h-6 w-6 rounded-full bg-destructive text-destructive-foreground hover:bg-destructive/90 shadow-md cursor-pointer border-0"
        style={{ 
          position: 'absolute',
          zIndex: 100,
          bottom: '-12px',
          right: '-12px'
        }}
        title="Delete node"
      >
        <X className="h-3 w-3" />
      </button>
      
      {/* Input Handle - single target handle at the left */}
      <Handle
        type="target"
        position={Position.Left}
        className="w-3 h-3 !bg-primary"
      />
      
      {/* Node Label */}
      <div className="font-medium text-sm mb-2 flex items-center gap-1.5">
        {isAiLocked && (
          <Lock
            className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 flex-shrink-0"
            data-testid={`ai-node-lock-icon-${id}`}
          />
        )}
        {String(data.label || 'Node')}
      </div>

      {/* Locked AI Agent notice */}
      {isAiLocked && (
        <div className="text-xs text-amber-600 dark:text-amber-400 mb-2">
          AI Studio access required
        </div>
      )}
      
      {/* Show button/option count if multiple outputs exist */}
      {hasMultipleOutputs && totalOutputs > 0 && (
        <div className="text-xs text-muted-foreground mb-2">
          {totalOutputs} output{totalOutputs > 1 ? 's' : ''}
        </div>
      )}
      
      {/* Output Handles - only for non-end nodes */}
      {!isEndNode && (
        <>
          {/* Output Handles - one for each button */}
          {buttons.length > 0 && (
            <div className="space-y-1 mt-3">
              {buttons.map((button: any, index: number) => {
                return (
                  <div key={button.id} className="relative flex items-center justify-end gap-2 h-6">
                    <Badge 
                      variant="secondary" 
                      className="text-xs truncate max-w-[140px] bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/20"
                      title={button.title || `Button ${index + 1}`}
                    >
                      {button.title || `Button ${index + 1}`}
                    </Badge>
                    <Handle
                      type="source"
                      position={Position.Right}
                      id={button.id}
                      className="!w-3 !h-3 !bg-blue-500 !border-2 !border-white dark:!border-gray-800"
                      style={{ 
                        position: 'absolute',
                        right: '-12px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
          
          {/* Output Handles - one for each list row */}
          {listRowIds.length > 0 && (
            <div className="space-y-1 mt-3">
              {listRowIds.map((row, index) => {
                return (
                  <div key={row.id} className="relative flex items-center justify-end gap-2 h-6">
                    <Badge 
                      variant="secondary" 
                      className="text-xs truncate max-w-[140px] bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20"
                      title={`${row.sectionTitle ? row.sectionTitle + ' - ' : ''}${row.title}`}
                    >
                      {row.title}
                    </Badge>
                    <Handle
                      type="source"
                      position={Position.Right}
                      id={row.id}
                      className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                      style={{ 
                        position: 'absolute',
                        right: '-12px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
          
          {/* Output Handles - one for each carousel quick reply button */}
          {carouselQuickReplies.length > 0 && (
            <div className="space-y-1 mt-3">
              {carouselQuickReplies.map((quickReply, index) => {
                return (
                  <div key={quickReply.id} className="relative flex items-center justify-end gap-2 h-6">
                    <Badge 
                      variant="secondary" 
                      className="text-xs truncate max-w-[140px] bg-purple-500/10 text-purple-700 dark:text-purple-300 border-purple-500/20"
                      title={`Card ${quickReply.cardIndex + 1}: ${quickReply.title}`}
                    >
                      {quickReply.title}
                    </Badge>
                    <Handle
                      type="source"
                      position={Position.Right}
                      id={quickReply.id}
                      className="!w-3 !h-3 !bg-purple-500 !border-2 !border-white dark:!border-gray-800"
                      style={{ 
                        position: 'absolute',
                        right: '-12px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
          
          {/* HTTP Request Node - success and error outputs */}
          {isHttpNode && (
            <div className="space-y-1 mt-3">
              {/* Success path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20"
                  title="Success (2xx responses)"
                >
                  Success
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="success"
                  className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              {/* Error path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/20"
                  title="Error (non-2xx or network errors)"
                >
                  Error
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="error"
                  className="!w-3 !h-3 !bg-red-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
            </div>
          )}
          
          {/* Google Sheets Node - success and error outputs */}
          {isSheetsNode && (
            <div className="space-y-1 mt-3">
              {/* Success path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20"
                  title="Success (operation completed)"
                >
                  Success
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="success"
                  className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              {/* Error path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/20"
                  title="Error (API error or row not found)"
                >
                  Error
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="error"
                  className="!w-3 !h-3 !bg-red-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
            </div>
          )}
          
          {/* AI Agent Node - button + success + handover + error outputs */}
          {isAiNode && (
            <div className="space-y-1 mt-3">
              {/* Success path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20"
                  title="Success (the model answered)"
                >
                  Success
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="success"
                  className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              {/* List path (send_list) */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20"
                  title="List (the AI offered 4–10 options)"
                >
                  List
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="list"
                  className="!w-3 !h-3 !bg-amber-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              {/* Handover path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20"
                  title="Handover (the AI asked for a human)"
                >
                  Handover
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="handover"
                  className="!w-3 !h-3 !bg-amber-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              {/* Error path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/20"
                  title="Error (missing API key, timeout, provider error)"
                >
                  Error
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="error"
                  className="!w-3 !h-3 !bg-red-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
            </div>
          )}
          
          {/* Booking Node - booked and no_slots outputs */}
          {isBookingNode && (
            <div className="space-y-1 mt-3">
              {/* Booked path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-green-600 text-white border-green-700"
                  title="Appointment booked successfully"
                >
                  Booked
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="booked"
                  className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              {/* No slots path */}
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge 
                  variant="secondary" 
                  className="text-xs truncate max-w-[140px] bg-amber-500 text-white border-amber-600"
                  title="No available time slots"
                >
                  No Slots
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="no_slots"
                  className="!w-3 !h-3 !bg-amber-500 !border-2 !border-white dark:!border-gray-800"
                  style={{ 
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
            </div>
          )}
          
          {/* Condition Node - true and false outputs */}
          {isConditionNode && (
            <div className="space-y-1 mt-3">
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge
                  variant="secondary"
                  className="text-xs truncate max-w-[140px] bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20"
                  title="Condition is true"
                >
                  True
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="true"
                  className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                  style={{
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
              <div className="relative flex items-center justify-end gap-2 h-6">
                <Badge
                  variant="secondary"
                  className="text-xs truncate max-w-[140px] bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/20"
                  title="Condition is false"
                >
                  False
                </Badge>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="false"
                  className="!w-3 !h-3 !bg-red-500 !border-2 !border-white dark:!border-gray-800"
                  style={{
                    position: 'absolute',
                    right: '-12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                  }}
                />
              </div>
            </div>
          )}

          {/* Handover node - single success output */}
          {isHandoverNode && (
            <div className="relative mt-3 flex items-center justify-end gap-2 h-6">
              <Badge
                variant="secondary"
                className="text-xs truncate max-w-[140px] bg-green-500/10 text-green-700 dark:text-green-300 border-green-500/20"
                title="Success"
              >
                Success
              </Badge>
              <Handle
                type="source"
                position={Position.Right}
                id="success"
                className="!w-3 !h-3 !bg-green-500 !border-2 !border-white dark:!border-gray-800"
                style={{
                  position: 'absolute',
                  right: '-12px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                }}
              />
            </div>
          )}

          {/* Default single output handle if no buttons/options and not HTTP/Condition/Booking/Sheets/AI/Handover node */}
          {!hasMultipleOutputs && !isHttpNode && !isSheetsNode && !isAiNode && !isConditionNode && !isBookingNode && !isHandoverNode && (
            <Handle
              type="source"
              position={Position.Right}
              className="w-3 h-3 !bg-primary"
            />
          )}
        </>
      )}
    </div>
  );
});

CustomWorkflowNode.displayName = 'CustomWorkflowNode';
